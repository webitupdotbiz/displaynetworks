#!/usr/bin/env python3
"""Install or upgrade unattended recovery on a Display Networks kiosk."""

import contextlib
import errno
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


SOURCE = Path(__file__).resolve().parent
STATE = Path("/var/lib/displaynetworks-display-setup")
KIOSK = Path("/usr/local/bin/displaynetworks-kiosk.sh")
LIB = Path("/usr/local/lib/displaynetworks")
APT = Path("/etc/apt/apt.conf.d")
SYSTEMD = Path("/etc/systemd/system")

SERVICE = b"""[Unit]
Description=Reboot display after updates when its server is reachable

[Service]
Type=oneshot
ExecStart=/usr/local/lib/displaynetworks/display-reboot.sh
"""
TIMER = b"""[Unit]
Description=Check whether a display update reboot is safe

[Timer]
OnBootSec=15min
OnActiveSec=15min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
"""
APT_POLICY = b'Unattended-Upgrade::Automatic-Reboot "false";\n'


def require_root():
    if os.geteuid() != 0:
        raise RuntimeError("Run this installer as root")


def safe_directory(path):
    path.mkdir(mode=0o755, parents=True, exist_ok=True)
    if path.resolve() != path or path.is_symlink():
        raise RuntimeError(f"Refusing symlinked directory: {path}")
    info = path.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise RuntimeError(f"Unsafe directory ownership or permissions: {path}")


def read_regular(path):
    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Expected a regular file: {path}")
    info = path.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise RuntimeError(f"Unsafe file ownership or permissions: {path}")
    return path.read_bytes()


def read_source(path):
    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Expected a regular source file: {path}")
    return path.read_bytes()


def atomic_write(path, data, mode):
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
            os.fchmod(target.fileno(), mode)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


@contextlib.contextmanager
def setup_lock():
    path = STATE / "lock"
    if path.is_symlink():
        raise RuntimeError("Refusing symlinked setup lock")
    inherited = False
    try:
        fd_info = os.fstat(9)
    except OSError as error:
        if error.errno != errno.EBADF:
            raise
        fd_info = None
    try:
        path_info = path.stat()
        if fd_info is not None:
            inherited = (fd_info.st_dev, fd_info.st_ino) == (path_info.st_dev, path_info.st_ino)
    except FileNotFoundError:
        pass
    fd = os.dup(9) if inherited else os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        if os.fstat(fd).st_uid != os.geteuid():
            raise RuntimeError("Unexpected setup lock owner")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError("Another display setup is running") from error
        yield
    finally:
        os.close(fd)


def install_managed(name, path, data, mode):
    candidate = STATE / f"{name}.candidate"
    intent = STATE / f"{name}.intent"
    if path.exists() or path.is_symlink():
        existing = read_regular(path)
        if not intent.exists():
            raise RuntimeError(f"Refusing to overwrite an unmanaged file: {path}")
        old = read_regular(candidate) if candidate.exists() else None
        if existing != old and existing != data:
            raise RuntimeError(f"Managed file has been changed: {path}")
    else:
        atomic_write(intent, b"", 0o600)
    atomic_write(path, data, mode)
    atomic_write(candidate, data, 0o600)


def patched_kiosk():
    candidate = STATE / "kiosk.candidate"
    original = read_regular(candidate)
    current = read_regular(KIOSK)
    # Deployed launchers contain one of these two internet waits.
    old_waits = (
        b'    until (echo > /dev/tcp/1.1.1.1/53) &>/dev/null; do sleep 1; done\n',
        b'    if ! (echo > /dev/tcp/1.1.1.1/53) &>/dev/null; then\n'
        b'        sleep 2\n'
        b'        continue\n'
        b'    fi\n',
    )
    old_launch = b'    "$browser" \\\n'
    old_end = b'        --app="$url"\n    sleep 1\n'
    new_launch = b'    if /usr/bin/python3 /usr/local/lib/displaynetworks/kiosk-supervisor.py "$browser" "$url" \\\n'
    new_end = (b'        --app="$url"; then\n'
               b'        :\n'
               b'    else\n'
               b'        echo "Kiosk browser or supervisor exited; restarting." >&2\n'
               b'    fi\n'
               b'    sleep 1\n')
    if new_launch in original:
        updated = original
    else:
        waits = [wait for wait in old_waits if wait in original]
        if len(waits) != 1 or any(original.count(part) != 1 for part in (waits[0], old_launch, old_end)):
            raise RuntimeError("Unrecognized kiosk launcher; refusing to change it")
        updated = original.replace(waits[0], b"").replace(old_launch, new_launch).replace(old_end, new_end)
    if current not in (original, updated):
        raise RuntimeError("Kiosk launcher differs from the saved setup; refusing to change it")
    return updated


def update_kiosk():
    candidate = STATE / "kiosk.candidate"
    updated = patched_kiosk()
    subprocess.run(["bash", "-n"], input=updated, check=True)
    atomic_write(KIOSK, updated, 0o755)
    atomic_write(candidate, updated, 0o600)


def install():
    require_root()
    if not (STATE / "config").is_file():
        raise RuntimeError("Display Networks kiosk setup must be completed first")
    safe_directory(STATE)
    with setup_lock():
        install_locked()


def install_locked():
    for path in (KIOSK.parent, LIB, APT, SYSTEMD):
        safe_directory(path)
    patched_kiosk()
    if not shutil.which("curl"):
        subprocess.run(["apt-get", "install", "-y", "curl"], check=True)
    install_managed("recovery-supervisor", LIB / "kiosk-supervisor.py",
                    read_source(SOURCE / "kiosk-supervisor.py"), 0o755)
    install_managed("recovery-reboot", LIB / "display-reboot.sh",
                    read_source(SOURCE / "display-reboot.sh"), 0o755)
    install_managed("recovery-service", SYSTEMD / "displaynetworks-reboot.service", SERVICE, 0o644)
    install_managed("recovery-timer", SYSTEMD / "displaynetworks-reboot.timer", TIMER, 0o644)
    install_managed("recovery-apt", APT / "99zz-displaynetworks-reboot", APT_POLICY, 0o644)
    effective = subprocess.run(
        ["apt-config", "shell", "VALUE", "Unattended-Upgrade::Automatic-Reboot"],
        check=True, capture_output=True, text=True,
    )
    if effective.stdout.strip() != "VALUE='false'":
        raise RuntimeError("Another APT configuration overrides the guarded reboot policy")
    update_kiosk()
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", "displaynetworks-reboot.timer"], check=True)
    print("Display recovery installed. Restart the kiosk session to activate browser supervision.")


if __name__ == "__main__":
    try:
        install()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Display recovery installation failed: {error}", file=sys.stderr)
        sys.exit(1)
