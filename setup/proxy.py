import asyncio
import hashlib
import ipaddress
import logging
import os
import re
import shutil
import socket
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Dict, Optional, Tuple
from urllib.parse import urljoin, urlparse

from aiohttp import ClientSession, ClientTimeout, TCPConnector, ThreadedResolver, web

HOST = os.environ.get("KIOSK_CACHE_HOST", "127.0.0.1")
PORT = int(os.environ.get("KIOSK_CACHE_PORT", "8080"))
CACHE_DIR = Path(os.environ.get("KIOSK_CACHE_DIR", "/var/cache/kiosk-proxy"))
CACHE_MAX_BYTES = int(os.environ.get("KIOSK_CACHE_MAX_BYTES", "0"))
CACHE_MIN_FREE_BYTES = int(os.environ.get("KIOSK_CACHE_MIN_FREE_BYTES", str(1024**3)))
MEDIA_CHECK_SECONDS = int(os.environ.get("KIOSK_CACHE_MEDIA_CHECK_SECONDS", "86400"))
ASSET_CHECK_SECONDS = int(os.environ.get("KIOSK_CACHE_ASSET_CHECK_SECONDS", "3600"))
RETRY_SECONDS = 300
LOGGER = logging.getLogger("kiosk-proxy")

LOOPBACK_IPS = {"127.0.0.1", "::1"}
MEDIA_EXTENSIONS = {".mp4", ".webm", ".m4v", ".mov"}
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
MAX_REDIRECTS = 5
HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
}

Handler = Callable[[web.Request], Awaitable[web.StreamResponse]]


def is_loopback_request(request: web.Request) -> bool:
    peername = request.transport.get_extra_info("peername") if request.transport else None
    host = peername[0] if peername else request.remote
    if not host:
        return False
    return host.split("%", 1)[0] in LOOPBACK_IPS


@web.middleware
async def loopback_only_middleware(
    request: web.Request,
    handler: Handler,
) -> web.StreamResponse:
    if not is_loopback_request(request):
        return web.Response(status=403, text="Loopback only")
    return await handler(request)


def is_public_host(hostname: Optional[str]) -> bool:
    if not hostname:
        return False
    host = hostname.strip("[]").lower()
    if host in {"localhost", "localhost.localdomain"}:
        return False

    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return False

    addrs = {info[4][0].split("%", 1)[0] for info in infos if info[4]}
    if not addrs:
        return False

    for raw in addrs:
        ip = ipaddress.ip_address(raw)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
            or not ip.is_global
        ):
            return False
    return True


def validate_target_url(raw_url: Optional[str]) -> Optional[str]:
    if not raw_url:
        return None
    parsed = urlparse(raw_url)
    if parsed.scheme not in {"http", "https"}:
        return None
    if not is_public_host(parsed.hostname):
        return None
    return raw_url


def parse_http_url(raw_url: Optional[str]) -> Optional[str]:
    if not raw_url:
        return None
    parsed = urlparse(raw_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    return raw_url


def cache_key_paths(url: str) -> Tuple[Path, Path, Path]:
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()
    bucket = CACHE_DIR / digest[:2]
    return (
        bucket / f"{digest}.bin",
        bucket / f"{digest}.meta",
        bucket / f"{digest}.part",
    )


def is_media_url(url: str) -> bool:
    ext = Path(urlparse(url).path).suffix.lower()
    return ext in MEDIA_EXTENSIONS


def parse_range(header: Optional[str], total_size: int) -> Optional[Tuple[int, int]]:
    if not header:
        return None
    match = RANGE_RE.match(header.strip())
    if not match:
        return None
    start_s, end_s = match.groups()
    if not start_s and not end_s:
        return None
    if start_s:
        start = int(start_s)
        end = int(end_s) if end_s else total_size - 1
    else:
        suffix_len = int(end_s)
        if suffix_len <= 0:
            return None
        start = max(0, total_size - suffix_len)
        end = total_size - 1
    if start >= total_size or start > end:
        return None
    return start, min(end, total_size - 1)


def read_meta(meta_path: Path) -> Tuple[str, str, str, float]:
    if not meta_path.exists():
        return "application/octet-stream", "", "", 0
    lines = meta_path.read_text(encoding="utf-8", errors="replace").splitlines()
    content_type = lines[0] if len(lines) > 0 else "application/octet-stream"
    etag = lines[1] if len(lines) > 1 else ""
    last_modified = lines[2] if len(lines) > 2 else ""
    try:
        checked = float(lines[3]) if len(lines) > 3 else 0
    except ValueError:
        LOGGER.warning("Invalid validation time in %s", meta_path)
        checked = 0
    return content_type, etag, last_modified, checked


def write_meta(
    meta_path: Path, content_type: str, etag: str, last_modified: str, checked: float
) -> None:
    tmp_meta = meta_path.with_suffix(".meta.tmp")
    tmp_meta.write_text(
        f"{content_type}\n{etag}\n{last_modified}\n{checked}\n", encoding="utf-8"
    )
    os.replace(tmp_meta, meta_path)


def cache_files() -> list[Path]:
    return [path for path in CACHE_DIR.glob("*/*") if path.suffix in {".bin", ".part", ".tmp"}]


def ensure_capacity(app: web.Application, additional: int, protected: Optional[Path] = None) -> bool:
    files = cache_files()
    usage = sum(path.stat().st_size for path in files if path.exists())
    disk = shutil.disk_usage(CACHE_DIR)
    free = disk.free
    if (CACHE_MAX_BYTES and additional > CACHE_MAX_BYTES) or (
        additional + CACHE_MIN_FREE_BYTES > disk.total
    ):
        return False
    if (not CACHE_MAX_BYTES or usage + additional <= CACHE_MAX_BYTES) and (
        free - additional >= CACHE_MIN_FREE_BYTES
    ):
        return True

    size_pressure = bool(CACHE_MAX_BYTES and usage + additional > CACHE_MAX_BYTES)
    free_pressure = free - additional < CACHE_MIN_FREE_BYTES
    target_usage = max(0, CACHE_MAX_BYTES * 9 // 10 - additional)
    target_free = CACHE_MIN_FREE_BYTES + CACHE_MIN_FREE_BYTES // 4 + additional
    active = set(app["active"])
    active.update(cache_key_paths(url)[0] for url in app["inflight"])
    if protected is not None:
        active.add(protected)
    candidates = sorted(
        (path for path in files if path.suffix == ".bin" and path not in active),
        key=lambda path: path.stat().st_mtime,
    )
    stats = [path.stat() for path in candidates]
    if (CACHE_MAX_BYTES and usage - sum(stat.st_size for stat in stats) + additional > CACHE_MAX_BYTES) or (
        free + sum(stat.st_blocks * 512 for stat in stats) - additional < CACHE_MIN_FREE_BYTES
    ):
        return False
    for path in candidates:
        size = path.stat().st_size
        path.unlink()
        path.with_suffix(".meta").unlink(missing_ok=True)
        usage -= size
        free = shutil.disk_usage(CACHE_DIR).free
        LOGGER.info("Evicted cached file %s", path)
        if (not size_pressure or usage <= target_usage) and (
            not free_pressure or free >= target_free
        ):
            return True
    return (not CACHE_MAX_BYTES or usage + additional <= CACHE_MAX_BYTES) and (
        free - additional >= CACHE_MIN_FREE_BYTES
    )


def mark_used(data_path: Path) -> None:
    now = time.time()
    if now - data_path.stat().st_mtime >= 60:
        os.utime(data_path, (now, now))


def cache_headers(headers: Dict[str, str]) -> Dict[str, str]:
    headers = {key: value for key, value in headers.items() if key.lower() != "cache-control"}
    headers["Cache-Control"] = "no-store"
    return headers


def base_cors_headers() -> Dict[str, str]:
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type",
    }


async def fetch_with_ssrf_checks(
    session: ClientSession,
    method: str,
    target_url: str,
    headers: Optional[Dict[str, str]] = None,
):
    current_url = target_url
    req_headers = dict(headers or {})
    for _ in range(MAX_REDIRECTS + 1):
        if not await asyncio.to_thread(validate_target_url, current_url):
            raise ValueError("Blocked redirect or non-public target host")
        resp = await session.request(method, current_url, headers=req_headers, allow_redirects=False)
        if resp.status in {301, 302, 303, 307, 308} and "Location" in resp.headers:
            location = resp.headers["Location"]
            await resp.release()
            current_url = urljoin(current_url, location)
            if resp.status == 303 and method != "HEAD":
                method = "GET"
            continue
        return resp
    raise RuntimeError("Too many redirects")


def schedule_cache_update(app: web.Application, url: str, refresh: bool = False) -> None:
    data_path, meta_path, part_path = cache_key_paths(url)
    if not refresh and data_path.exists() and data_path.stat().st_size > 0:
        return

    inflight: Dict[str, asyncio.Task[None]] = app["inflight"]
    existing = inflight.get(url)
    if existing and not existing.done():
        return

    async def _worker() -> None:
        session: ClientSession = app["session"]
        resp = None
        try:
            data_path.parent.mkdir(parents=True, exist_ok=True)
            content_type, etag, last_modified, _ = read_meta(meta_path)
            headers = {}
            if refresh and etag:
                headers["If-None-Match"] = etag
            if refresh and last_modified:
                headers["If-Modified-Since"] = last_modified
            resp = await fetch_with_ssrf_checks(session, "GET", url, headers=headers)
            if resp.status == 304 and data_path.exists():
                write_meta(meta_path, content_type, etag, last_modified, time.time())
                app["retry_after"].pop(url, None)
                return
            if resp.status != 200:
                LOGGER.warning("Cache update for %s returned HTTP %s", url, resp.status)
                app["retry_after"][url] = time.time() + RETRY_SECONDS
                return
            content_type = resp.headers.get("Content-Type", "application/octet-stream")
            etag = resp.headers.get("ETag", "")
            last_modified = resp.headers.get("Last-Modified", "")
            length = resp.content_length
            if length is not None:
                existing_size = data_path.stat().st_size if data_path.exists() else 0
                disk = shutil.disk_usage(CACHE_DIR)
                if (CACHE_MAX_BYTES and length + existing_size > CACHE_MAX_BYTES) or (
                    length + CACHE_MIN_FREE_BYTES > disk.total
                ):
                    LOGGER.warning("Cache update for %s is too large to retain", url)
                    app["retry_after"][url] = time.time() + RETRY_SECONDS
                    return
            with part_path.open("wb", buffering=0) as out:
                async for chunk in resp.content.iter_chunked(256 * 1024):
                    if not ensure_capacity(app, len(chunk), data_path):
                        raise OSError("Insufficient cache space")
                    out.write(chunk)
            if part_path.stat().st_size == 0:
                raise ValueError("Empty cache response")
            meta_path.unlink(missing_ok=True)
            os.replace(part_path, data_path)
            write_meta(meta_path, content_type, etag, last_modified, time.time())
            app["retry_after"].pop(url, None)
        except (OSError, ValueError, asyncio.TimeoutError) as exc:
            LOGGER.warning("Cache update for %s failed: %s", url, exc)
            app["retry_after"][url] = time.time() + RETRY_SECONDS
        except Exception:
            LOGGER.exception("Cache update for %s failed", url)
            app["retry_after"][url] = time.time() + RETRY_SECONDS
        finally:
            try:
                part_path.unlink(missing_ok=True)
            except OSError:
                LOGGER.exception("Unable to remove partial cache file %s", part_path)
            try:
                if resp is not None:
                    await resp.release()
            finally:
                inflight.pop(url, None)

    task = asyncio.create_task(_worker())
    inflight[url] = task


async def serve_local_file(
    request: web.Request,
    data_path: Path,
    content_type: str,
    etag: str,
) -> web.StreamResponse:
    with data_path.open("rb") as fh:
        total_size = os.fstat(fh.fileno()).st_size
        headers = base_cors_headers()
        headers["Content-Type"] = content_type
        headers["Accept-Ranges"] = "bytes"
        headers["Cache-Control"] = "no-store"
        if etag:
            headers["ETag"] = etag

        range_header = request.headers.get("Range")
        if range_header:
            parsed = parse_range(range_header, total_size)
            if not parsed:
                return web.Response(
                    status=416,
                    headers={**headers, "Content-Range": f"bytes */{total_size}"},
                )
            start, end = parsed
            length = end - start + 1
            headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"
            headers["Content-Length"] = str(length)
            resp = web.StreamResponse(status=206, headers=headers)
            fh.seek(start)
        else:
            length = total_size
            headers["Content-Length"] = str(length)
            resp = web.StreamResponse(status=200, headers=headers)

        await resp.prepare(request)
        try:
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                await resp.write(chunk)
            await resp.write_eof()
        except (ConnectionResetError, asyncio.CancelledError):
            return resp
        return resp


async def proxy_passthrough(request: web.Request, target_url: str) -> web.StreamResponse:
    session: ClientSession = request.app["session"]
    forward_headers: Dict[str, str] = {}
    if "Range" in request.headers:
        forward_headers["Range"] = request.headers["Range"]
    if "Accept" in request.headers:
        forward_headers["Accept"] = request.headers["Accept"]

    upstream = None
    try:
        upstream = await fetch_with_ssrf_checks(
            session, request.method, target_url, headers=forward_headers
        )
        headers = base_cors_headers()
        for k, v in upstream.headers.items():
            if k.lower() not in HOP_BY_HOP:
                headers[k] = v

        resp = web.StreamResponse(status=upstream.status, headers=cache_headers(headers))
        await resp.prepare(request)
        if request.method != "HEAD":
            async for chunk in upstream.content.iter_chunked(256 * 1024):
                await resp.write(chunk)
        await resp.write_eof()
        return resp
    except (ConnectionResetError, asyncio.CancelledError):
        return web.Response(status=499)
    except Exception as exc:
        return web.Response(status=503, text=f"Upstream unavailable: {exc}")
    finally:
        if upstream is not None:
            await upstream.release()


async def dispatch_target(request: web.Request, target_url: str) -> web.StreamResponse:
    parsed_url = parse_http_url(target_url)
    if not parsed_url:
        return web.Response(status=400, text="Invalid target URL")

    data_path, meta_path, _ = cache_key_paths(parsed_url)
    media = is_media_url(parsed_url)

    if data_path.exists() and data_path.stat().st_size > 0:
        content_type, etag, _, checked = read_meta(meta_path)
        if request.method == "HEAD":
            size = data_path.stat().st_size
            hdrs = base_cors_headers()
            hdrs["Content-Type"] = content_type
            hdrs["Content-Length"] = str(size)
            hdrs["Accept-Ranges"] = "bytes"
            return web.Response(status=200, headers=cache_headers(hdrs))
        range_header = request.headers.get("Range")
        valid = not range_header or parse_range(range_header, data_path.stat().st_size)
        if valid:
            try:
                mark_used(data_path)
            except OSError:
                LOGGER.exception("Unable to record cache use for %s", data_path)
            interval = MEDIA_CHECK_SECONDS if media else ASSET_CHECK_SECONDS
            now = time.time()
            if now - checked >= interval and now >= request.app["retry_after"].get(parsed_url, 0):
                schedule_cache_update(request.app, parsed_url, refresh=True)
        active = request.app["active"]
        active[data_path] = active.get(data_path, 0) + 1
        try:
            return await serve_local_file(request, data_path, content_type, etag)
        finally:
            active[data_path] -= 1
            if not active[data_path]:
                del active[data_path]

    if not await asyncio.to_thread(validate_target_url, parsed_url):
        return web.Response(status=400, text="Invalid or blocked target URL")

    if media:
        schedule_cache_update(request.app, parsed_url)
        return await proxy_passthrough(request, parsed_url)

    session: ClientSession = request.app["session"]
    upstream = None
    try:
        upstream = await fetch_with_ssrf_checks(session, "GET", parsed_url)
        body = await upstream.read()
        if upstream.status == 200:
            content_type = upstream.headers.get("Content-Type", "application/octet-stream")
            etag = upstream.headers.get("ETag", "")
            last_modified = upstream.headers.get("Last-Modified", "")
            tmp_path = data_path.with_suffix(".tmp")
            try:
                data_path.parent.mkdir(parents=True, exist_ok=True)
                if body and ensure_capacity(request.app, len(body), data_path):
                    tmp_path.write_bytes(body)
                    meta_path.unlink(missing_ok=True)
                    os.replace(tmp_path, data_path)
                    write_meta(meta_path, content_type, etag, last_modified, time.time())
                elif body:
                    LOGGER.warning("Insufficient cache space for %s", parsed_url)
            except OSError:
                LOGGER.exception("Unable to cache %s", parsed_url)
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    LOGGER.exception("Unable to remove partial cache file %s", tmp_path)

        headers = base_cors_headers()
        for k, v in upstream.headers.items():
            if k.lower() not in HOP_BY_HOP:
                headers[k] = v
        if request.method == "HEAD":
            return web.Response(status=upstream.status, headers=cache_headers(headers))
        return web.Response(status=upstream.status, body=body, headers=cache_headers(headers))
    except Exception:
        LOGGER.exception("Unable to fetch %s", parsed_url)
        if data_path.exists() and data_path.stat().st_size > 0:
            content_type, etag, _, _ = read_meta(meta_path)
            return await serve_local_file(request, data_path, content_type, etag)
        return web.Response(status=503, text="Offline and not in cache")
    finally:
        if upstream is not None:
            await upstream.release()


async def handle_options(request: web.Request) -> web.Response:
    return web.Response(status=204, headers=base_cors_headers())


async def handle_health(request: web.Request) -> web.Response:
    return web.json_response({
        "ok": True,
        "cache_dir": str(CACHE_DIR),
        "cache_bytes": sum(path.stat().st_size for path in cache_files() if path.exists()),
        "free_bytes": shutil.disk_usage(CACHE_DIR).free,
    })

def parse_proxy_host(raw_host: str) -> Optional[Tuple[str, Optional[int]]]:
    host = raw_host.strip().lower()
    if not host:
        return None
    if host.startswith("["):
        end = host.find("]")
        if end == -1:
            return None
        hostname = host[1:end]
        rest = host[end + 1 :]
        if not rest:
            return hostname, None
        if not rest.startswith(":"):
            return None
        port_str = rest[1:]
    elif ":" in host:
        hostname, port_str = host.rsplit(":", 1)
        if ":" in hostname:
            return None
    else:
        return host, None

    if not hostname or not port_str.isdigit():
        return None
    port = int(port_str)
    if not (1 <= port <= 65535):
        return None
    return hostname, port

async def handle_path_proxy(request: web.Request) -> web.StreamResponse:
    scheme = request.match_info["scheme"].lower()
    parsed_host = parse_proxy_host(request.match_info["host"])
    if scheme not in {"http", "https"} or not parsed_host:
        return web.Response(status=400, text="Invalid target host")
    hostname, port = parsed_host
    netloc = f"{hostname}:{port}" if port is not None else hostname
    rest = request.match_info.get("rest", "")
    target_url = f"{scheme}://{netloc}/{rest}"
    if request.query_string:
        target_url = f"{target_url}?{request.query_string}"
    return await dispatch_target(request, target_url)


async def handle_query_proxy(request: web.Request) -> web.StreamResponse:
    raw_u = request.query.get("u")
    if not raw_u:
        return web.Response(status=400, text="Missing u parameter")
    return await dispatch_target(request, raw_u)


async def maintain_cache(app: web.Application) -> None:
    while True:
        try:
            if not ensure_capacity(app, 0):
                LOGGER.warning("Cache cannot meet disk or size limits while files are active")
        except OSError:
            LOGGER.exception("Unable to maintain cache")
        await asyncio.sleep(300)


async def on_startup(app: web.Application) -> None:
    if min(CACHE_MAX_BYTES, CACHE_MIN_FREE_BYTES, MEDIA_CHECK_SECONDS, ASSET_CHECK_SECONDS) < 0:
        raise ValueError("Cache limits and check intervals must not be negative")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    app["inflight"] = {}
    app["active"] = {}
    app["retry_after"] = {}
    # aiodns keeps the DNS settings it saw at start, which may be before the network is up.
    app["session"] = ClientSession(
        connector=TCPConnector(resolver=ThreadedResolver()),
        timeout=ClientTimeout(total=None, sock_connect=10, sock_read=60),
    )
    for path in cache_files():
        if path.suffix in {".part", ".tmp"}:
            try:
                path.unlink()
            except OSError:
                LOGGER.exception("Unable to remove abandoned cache file %s", path)
    app["maintenance"] = asyncio.create_task(maintain_cache(app))


async def on_cleanup(app: web.Application) -> None:
    tasks = [app["maintenance"], *app["inflight"].values()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    session: ClientSession = app["session"]
    await session.close()


def create_app() -> web.Application:
    app = web.Application(middlewares=[loopback_only_middleware])
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    app.router.add_route("OPTIONS", "/{tail:.*}", handle_options)
    app.router.add_get("/health", handle_health)
    app.router.add_get("/p/{scheme}/{host}", handle_path_proxy)
    app.router.add_get("/p/{scheme}/{host}/{rest:.*}", handle_path_proxy)
    app.router.add_get("/", handle_query_proxy)
    return app


if __name__ == "__main__":
    web.run_app(create_app(), host=HOST, port=PORT)
