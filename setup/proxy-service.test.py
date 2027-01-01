#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.error import URLError
from urllib.request import urlopen


class ProxyServiceTests(unittest.TestCase):
    def test_service_configuration_starts_proxy_with_writable_cache(self):
        setup_dir = Path(__file__).parent
        setup = (setup_dir / "setup-display2.sh").read_text()
        unit_script = setup.split('cat > "$STATE_DIR/proxy-service.candidate" <<EOF\n', 1)[1]
        unit_script = unit_script.split("\nEOF\n", 1)[0]

        with tempfile.TemporaryDirectory() as temp:
            cache_dir = Path(temp) / "proxy-cache"
            env = {
                **os.environ,
                "APP_USER": "kiosk",
                "DNWHOME": str(setup_dir),
                "PROXY_CACHE_DIR": str(cache_dir),
            }
            unit = subprocess.run(
                ["bash", "-c", "cat <<EOF\n" + unit_script + "\nEOF\n"],
                env=env, text=True, capture_output=True, check=True,
            ).stdout
            settings = {}
            for line in unit.splitlines():
                if line.startswith("Environment="):
                    key, value = shlex.split(line.removeprefix("Environment="))[0].split("=", 1)
                    settings[key] = value
            self.assertEqual(settings["KIOSK_CACHE_HOST"], "127.0.0.1")
            self.assertEqual(settings["KIOSK_CACHE_PORT"], "80")
            self.assertEqual(settings["KIOSK_CACHE_DIR"], str(cache_dir))
            self.assertIn(f"ReadWritePaths={cache_dir}", unit)
            self.assertIn(f"ExecStart=/usr/bin/python3 {setup_dir}/proxy.py\n", unit)

            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            settings["KIOSK_CACHE_PORT"] = str(port)
            process = subprocess.Popen(
                [sys.executable, str(setup_dir / "proxy.py")],
                env={**os.environ, **settings}, stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE, text=True,
            )
            try:
                deadline = time.monotonic() + 5
                while True:
                    try:
                        with urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as response:
                            health = json.load(response)
                        break
                    except URLError:
                        if process.poll() is not None or time.monotonic() >= deadline:
                            self.fail("Proxy failed to start")
                        time.sleep(0.05)
                self.assertEqual(health["cache_dir"], str(cache_dir))
                self.assertTrue(cache_dir.is_dir())
            finally:
                process.terminate()
                _, stderr = process.communicate(timeout=5)
                if process.returncode not in (0, -15):
                    self.fail(f"Proxy exited unexpectedly: {stderr}")


if __name__ == "__main__":
    unittest.main()
