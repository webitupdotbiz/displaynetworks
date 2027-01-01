#!/usr/bin/env python3
import asyncio
import importlib.util
import os
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


spec = importlib.util.spec_from_file_location("kiosk_proxy", Path(__file__).with_name("proxy.py"))
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class ProxyCacheTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        for name, value in {
            "CACHE_DIR": Path(self.temp.name),
            "CACHE_MIN_FREE_BYTES": 0,
            "CACHE_MAX_BYTES": 0,
        }.items():
            self.enterContext(patch.object(proxy, name, value))
        self.enterContext(patch.object(proxy, "validate_target_url", side_effect=lambda url: url))
        self.body = b"old video"
        self.etag = '"old"'
        self.last_modified = ""
        self.status = 200
        self.gate = None
        self.requests = []

        async def upstream(request):
            self.requests.append(dict(request.headers))
            if self.gate:
                await self.gate.wait()
            if self.status != 200:
                return web.Response(status=self.status)
            if self.etag and request.headers.get("If-None-Match") == self.etag:
                return web.Response(status=304)
            if self.last_modified and request.headers.get("If-Modified-Since") == self.last_modified:
                return web.Response(status=304)
            headers = {}
            if self.etag:
                headers["ETag"] = self.etag
            if self.last_modified:
                headers["Last-Modified"] = self.last_modified
            return web.Response(body=self.body, headers=headers, content_type="video/mp4")

        upstream_app = web.Application()
        upstream_app.router.add_get("/{name}", upstream)
        self.upstream = TestServer(upstream_app)
        await self.upstream.start_server()
        self.client = TestClient(TestServer(proxy.create_app()))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()
        await self.upstream.close()

    def url(self, name):
        return str(self.upstream.make_url("/" + name))

    async def get(self, url, headers=None):
        return await self.client.get("/", params={"u": url}, headers=headers)

    async def finish_updates(self):
        tasks = list(self.client.server.app["inflight"].values())
        if tasks:
            await asyncio.wait_for(asyncio.gather(*tasks), 5)

    def expire_check(self, url):
        _, meta, _ = proxy.cache_key_paths(url)
        content_type, etag, modified, _ = proxy.read_meta(meta)
        proxy.write_meta(meta, content_type, etag, modified, 1)

    async def test_video_refresh_serves_old_file_then_replaces_and_revalidates(self):
        url = self.url("clip.mp4")
        response = await self.get(url)
        self.assertEqual(await response.read(), b"old video")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        await self.finish_updates()

        self.body = b"new video"
        self.etag = '"new"'
        self.expire_check(url)
        self.gate = asyncio.Event()
        response = await self.get(url, {"Range": "bytes=0-2"})
        self.assertEqual(response.status, 206)
        self.assertEqual(await response.read(), b"old")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(proxy.cache_key_paths(url)[0].read_bytes(), b"old video")
        self.gate.set()
        await self.finish_updates()
        self.gate = None
        self.assertEqual(proxy.cache_key_paths(url)[0].read_bytes(), b"new video")
        self.assertEqual(self.requests[-1]["If-None-Match"], '"old"')

        self.expire_check(url)
        response = await self.get(url)
        self.assertEqual(await response.read(), b"new video")
        await self.finish_updates()
        self.assertEqual(self.requests[-1]["If-None-Match"], '"new"')
        self.assertGreater(proxy.read_meta(proxy.cache_key_paths(url)[1])[3], 1)
        count = len(self.requests)
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.assertEqual(len(self.requests), count)

    async def test_offline_refresh_keeps_cached_content_and_retries_later(self):
        url = self.url("clip.mp4")
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.status = 503
        self.expire_check(url)
        response = await self.get(url)
        self.assertEqual(await response.read(), b"old video")
        await self.finish_updates()
        self.assertEqual(proxy.cache_key_paths(url)[0].read_bytes(), b"old video")
        count = len(self.requests)
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.assertEqual(len(self.requests), count)

    async def test_asset_uses_last_modified_and_updates_in_background(self):
        url = self.url("layout.css")
        self.etag = ""
        self.last_modified = "Wed, 21 Oct 2015 07:28:00 GMT"
        self.body = b"old css"
        response = await self.get(url)
        self.assertEqual(await response.read(), b"old css")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.expire_check(url)
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.assertEqual(self.requests[-1]["If-Modified-Since"], self.last_modified)
        self.body = b"new css"
        self.last_modified = "Thu, 22 Oct 2015 07:28:00 GMT"
        self.expire_check(url)
        response = await self.get(url)
        self.assertEqual(await response.read(), b"old css")
        await self.finish_updates()
        response = await self.get(url)
        self.assertEqual(await response.read(), b"new css")

    async def test_eviction_uses_valid_get_access_and_protects_active_files(self):
        urls = [self.url(f"{n}.mp4") for n in range(3)]
        for index, url in enumerate(urls):
            data, meta, _ = proxy.cache_key_paths(url)
            data.parent.mkdir(parents=True, exist_ok=True)
            data.write_bytes(b"1234")
            proxy.write_meta(meta, "video/mp4", "", "", time.time())
            os.utime(data, (100 + index, 100 + index))

        response = await self.get(urls[0], {"Range": "bytes=0-1"})
        self.assertEqual(await response.read(), b"12")
        response = await self.get(urls[1], {"Range": "bytes=999-"})
        self.assertEqual(response.status, 416)
        await response.read()
        self.assertEqual(proxy.cache_key_paths(urls[1])[0].stat().st_mtime, 101)

        active = proxy.cache_key_paths(urls[2])[0]
        self.client.server.app["active"][active] = 1
        with patch.object(proxy, "CACHE_MAX_BYTES", 12):
            self.assertTrue(proxy.ensure_capacity(self.client.server.app, 1))
        self.assertTrue(proxy.cache_key_paths(urls[0])[0].exists())
        self.assertFalse(proxy.cache_key_paths(urls[1])[0].exists())
        self.assertTrue(active.exists())
        del self.client.server.app["active"][active]

    async def test_oversized_refresh_keeps_previous_video(self):
        url = self.url("clip.mp4")
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.body = b"x" * 100
        self.etag = '"large"'
        self.expire_check(url)
        with patch.object(proxy, "CACHE_MAX_BYTES", 50):
            response = await self.get(url)
            self.assertEqual(await response.read(), b"old video")
            await self.finish_updates()
        data, _, part = proxy.cache_key_paths(url)
        self.assertEqual(data.read_bytes(), b"old video")
        self.assertFalse(part.exists())

    async def test_incomplete_refresh_keeps_old_file(self):
        url = self.url("clip.mp4")
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        self.expire_check(url)

        class BrokenContent:
            async def iter_chunked(self, size):
                yield b"partial"
                raise OSError("connection interrupted")

        class BrokenResponse:
            status = 200
            headers = {}
            content_length = None
            content = BrokenContent()

            async def release(self):
                pass

        async def broken_fetch(*args, **kwargs):
            return BrokenResponse()

        with patch.object(proxy, "fetch_with_ssrf_checks", broken_fetch):
            response = await self.get(url)
            self.assertEqual(await response.read(), b"old video")
            await self.finish_updates()
        data, _, part = proxy.cache_key_paths(url)
        self.assertEqual(data.read_bytes(), b"old video")
        self.assertFalse(part.exists())

    async def test_video_and_asset_have_distinct_check_intervals(self):
        video = self.url("clip.mp4")
        asset = self.url("layout.css")
        for url in (video, asset):
            data, meta, _ = proxy.cache_key_paths(url)
            data.parent.mkdir(parents=True, exist_ok=True)
            data.write_bytes(b"cached")
            proxy.write_meta(meta, "application/octet-stream", "", "", time.time() - 7200)
        self.gate = asyncio.Event()
        for url in (video, asset):
            response = await self.get(url)
            self.assertEqual(await response.read(), b"cached")
        self.assertNotIn(video, self.client.server.app["inflight"])
        self.assertIn(asset, self.client.server.app["inflight"])
        self.gate.set()
        await self.finish_updates()

    async def test_slow_dns_validation_does_not_block_cached_playback(self):
        url = self.url("clip.mp4")
        data, meta, _ = proxy.cache_key_paths(url)
        data.parent.mkdir(parents=True, exist_ok=True)
        data.write_bytes(b"cached")
        proxy.write_meta(meta, "video/mp4", "", "", 1)
        started = threading.Event()
        release = threading.Event()

        def slow_validation(target):
            started.set()
            release.wait(5)
            return target

        with patch.object(proxy, "validate_target_url", slow_validation):
            try:
                response = await asyncio.wait_for(self.get(url), 1)
                self.assertEqual(await response.read(), b"cached")
                self.assertTrue(await asyncio.wait_for(asyncio.to_thread(started.wait, 1), 2))
            finally:
                release.set()
            await self.finish_updates()

    async def test_free_disk_pressure_evicts_oldest_cache_entry(self):
        urls = [self.url(f"{n}.mp4") for n in range(2)]
        for index, url in enumerate(urls):
            data, _, _ = proxy.cache_key_paths(url)
            data.parent.mkdir(parents=True, exist_ok=True)
            data.write_bytes(b"1234")
            os.utime(data, (100 + index, 100 + index))
        oldest = proxy.cache_key_paths(urls[0])[0]

        def disk_usage(_):
            return SimpleNamespace(total=1000, free=99 if oldest.exists() else 130)

        with patch.object(proxy, "CACHE_MIN_FREE_BYTES", 100), \
                patch.object(proxy.shutil, "disk_usage", disk_usage):
            self.assertTrue(proxy.ensure_capacity(self.client.server.app, 0))
        self.assertFalse(oldest.exists())
        self.assertTrue(proxy.cache_key_paths(urls[1])[0].exists())

    async def test_impossible_limit_does_not_evict_other_files(self):
        first = proxy.cache_key_paths(self.url("first.mp4"))[0]
        active = proxy.cache_key_paths(self.url("active.mp4"))[0]
        for path in (first, active):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"12345678")
        self.client.server.app["active"][active] = 1
        with patch.object(proxy, "CACHE_MAX_BYTES", 10):
            self.assertFalse(proxy.ensure_capacity(self.client.server.app, 3))
        self.assertTrue(first.exists())
        self.assertTrue(active.exists())
        del self.client.server.app["active"][active]

    async def test_in_progress_response_uses_original_file_after_replacement(self):
        url = self.url("clip.mp4")
        response = await self.get(url)
        await response.read()
        await self.finish_updates()
        data, _, _ = proxy.cache_key_paths(url)
        replacement = data.with_suffix(".replacement")
        replacement.write_bytes(b"a different length")
        prepare = web.StreamResponse.prepare

        async def replace_before_prepare(response, request):
            if replacement.exists():
                os.replace(replacement, data)
            return await prepare(response, request)

        with patch.object(web.StreamResponse, "prepare", replace_before_prepare):
            response = await self.get(url)
            self.assertEqual(int(response.headers["Content-Length"]), len(b"old video"))
            self.assertEqual(await response.read(), b"old video")


if __name__ == "__main__":
    unittest.main()
