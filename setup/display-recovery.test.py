#!/usr/bin/env python3
import importlib.util
import fcntl
import os
from pathlib import Path
import subprocess
import tempfile
import types
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load_module("display_recovery_installer", HERE / "install-display-recovery.py")
supervisor = load_module("kiosk_supervisor", HERE / "kiosk-supervisor.py")


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.paths = {
            "STATE": root / "state",
            "KIOSK": root / "bin" / "displaynetworks-kiosk.sh",
            "LIB": root / "lib",
            "APT": root / "apt",
            "SYSTEMD": root / "systemd",
        }
        for key, path in self.paths.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            patcher = patch.object(installer, key, path)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.paths["STATE"].mkdir()
        self.paths["STATE"].chmod(0o700)
        self.paths["KIOSK"].parent.mkdir(exist_ok=True)
        self.paths["KIOSK"].parent.chmod(0o755)
        (self.paths["STATE"] / "config").write_bytes(b"setup")
        source = (HERE / "setup-display2.sh").read_text()
        kiosk = source.split('cat > "$STATE_DIR/kiosk.next" <<\'EOF\'\n', 1)[1].split("\nEOF\n", 1)[0] + "\n"
        self.kiosk = kiosk.encode()
        self.paths["KIOSK"].write_bytes(self.kiosk)
        self.paths["KIOSK"].chmod(0o755)
        candidate = self.paths["STATE"] / "kiosk.candidate"
        candidate.write_bytes(self.kiosk)
        candidate.chmod(0o600)
        self.root_patch = patch.object(installer, "require_root")
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)
        self.curl_patch = patch.object(installer.shutil, "which", return_value="/usr/bin/curl")
        self.curl_patch.start()
        self.addCleanup(self.curl_patch.stop)
        self.commands = []
        self.run_patch = patch.object(installer.subprocess, "run", side_effect=self.run_command)
        self.run_patch.start()
        self.addCleanup(self.run_patch.stop)

    def run_command(self, command, **_kwargs):
        self.commands.append(command)
        return types.SimpleNamespace(stdout="VALUE='false'\n")

    def test_installs_and_reinstalls_without_replacing_custom_kiosk(self):
        installer.install()
        changed = self.paths["KIOSK"].read_bytes()
        self.assertIn(b"kiosk-supervisor.py", changed)
        self.assertNotIn(b"/dev/tcp/1.1.1.1/53", changed)
        subprocess.check_call(["bash", "-n", str(self.paths["KIOSK"])])
        self.assertEqual(changed, (self.paths["STATE"] / "kiosk.candidate").read_bytes())
        self.assertEqual((self.paths["APT"] / "99zz-displaynetworks-reboot").read_bytes(), installer.APT_POLICY)
        self.assertIn(["systemctl", "enable", "--now", "displaynetworks-reboot.timer"], self.commands)
        installer.install()
        self.assertEqual(changed, self.paths["KIOSK"].read_bytes())
        self.paths["KIOSK"].write_text("custom kiosk\n")
        with self.assertRaisesRegex(RuntimeError, "differs"):
            installer.install()
        self.assertEqual(self.paths["KIOSK"].read_text(), "custom kiosk\n")

    def test_upgrades_launcher_with_the_earlier_internet_wait(self):
        current = (b"    if ! (echo > /dev/tcp/1.1.1.1/53) &>/dev/null; then\n"
                   b"        sleep 2\n        continue\n    fi\n")
        self.assertIn(current, self.kiosk)
        earlier = self.kiosk.replace(
            current, b"    until (echo > /dev/tcp/1.1.1.1/53) &>/dev/null; do sleep 1; done\n")
        self.paths["KIOSK"].write_bytes(earlier)
        (self.paths["STATE"] / "kiosk.candidate").write_bytes(earlier)
        installer.install()
        self.assertNotIn(b"/dev/tcp", self.paths["KIOSK"].read_bytes())
        self.assertIn(b"kiosk-supervisor.py", self.paths["KIOSK"].read_bytes())

    def test_resumes_if_interrupted_after_kiosk_replacement(self):
        updated = installer.patched_kiosk()
        self.paths["KIOSK"].write_bytes(updated)
        installer.install()
        self.assertEqual((self.paths["STATE"] / "kiosk.candidate").read_bytes(), updated)

    def test_refuses_to_run_while_setup_is_locked(self):
        lock = self.paths["STATE"] / "lock"
        with lock.open("w") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(RuntimeError, "setup is running"):
                installer.install()
        self.assertEqual(self.paths["KIOSK"].read_bytes(), self.kiosk)

    def test_rejects_an_apt_policy_override(self):
        def overriding(command, **_kwargs):
            self.commands.append(command)
            return types.SimpleNamespace(stdout="VALUE='true'\n")
        self.run_patch.stop()
        with patch.object(installer.subprocess, "run", side_effect=overriding):
            with self.assertRaisesRegex(RuntimeError, "overrides"):
                installer.install()
        self.assertNotIn(["systemctl", "enable", "--now", "displaynetworks-reboot.timer"], self.commands)
        self.assertEqual(self.paths["KIOSK"].read_bytes(), self.kiosk)


class RebootTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.marker = self.root / "reboot-required"
        self.config = self.root / "config.properties"
        self.config.write_text("url=https://example.test/channel\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        (self.bin / "curl").write_text('#!/bin/sh\nexit "${CURL_RESULT:-0}"\n')
        (self.bin / "systemctl").write_text(f'#!/bin/sh\necho "$*" >> "{self.root}/calls"\n')
        for path in self.bin.iterdir():
            path.chmod(0o755)
        script = (HERE / "display-reboot.sh").read_text()
        script = script.replace("/var/run/reboot-required", str(self.marker))
        script = script.replace("/usr/share/displaynetworks/config.properties", str(self.config))
        self.script = self.root / "reboot.sh"
        self.script.write_text(script)

    def run_check(self, curl_result="0"):
        return subprocess.run(
            ["bash", str(self.script)],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "CURL_RESULT": curl_result},
            text=True, capture_output=True, check=False,
        )

    def test_reboots_only_when_required_and_server_is_reachable(self):
        self.assertEqual(self.run_check().returncode, 0)
        self.assertFalse((self.root / "calls").exists())
        self.marker.touch()
        offline = self.run_check("7")
        self.assertIn("deferred", offline.stderr)
        self.assertFalse((self.root / "calls").exists())
        self.assertEqual(self.run_check().returncode, 0)
        self.assertEqual((self.root / "calls").read_text(), "reboot\n")

    def test_invalid_url_never_reboots(self):
        self.marker.touch()
        self.config.write_text("url=file:///invalid\n")
        self.assertNotEqual(self.run_check().returncode, 0)
        self.assertFalse((self.root / "calls").exists())


class SupervisorTests(unittest.TestCase):
    def test_only_main_frame_network_errors_trigger_retry(self):
        app = supervisor.Supervisor("browser", "https://example.test/channel", [])
        app.session = "s"
        app.frame = "main"
        app.handle({"method": "Network.requestWillBeSent", "sessionId": "s",
                    "params": {"type": "Document", "requestId": "sub", "frameId": "other"}})
        app.handle({"method": "Network.loadingFailed", "sessionId": "s",
                    "params": {"requestId": "sub", "errorText": "net::ERR_INTERNET_DISCONNECTED"}})
        self.assertIsNone(app.retry_at)
        app.handle({"method": "Network.requestWillBeSent", "sessionId": "s",
                    "params": {"type": "Document", "requestId": "main", "frameId": "main"}})
        app.handle({"method": "Network.loadingFailed", "sessionId": "s",
                    "params": {"requestId": "main", "errorText": "net::ERR_INTERNET_DISCONNECTED"}})
        self.assertIsNotNone(app.retry_at)
        app.handle({"method": "Network.responseReceived", "sessionId": "s",
                    "params": {"type": "Document", "requestId": "main", "frameId": "main",
                               "response": {"status": 200}}})
        self.assertIsNone(app.retry_at)

    def test_initial_http_error_is_detected_after_the_page_loads(self):
        app = supervisor.Supervisor("browser", "https://example.test/channel", [])
        app.commands[1] = "Runtime.evaluate"
        app.handle({"id": 1, "result": {"result": {
            "value": '{"url":"https://example.test/channel","status":503}'}}})
        self.assertIsNotNone(app.retry_at)

    def test_disconnect_after_headers_still_triggers_retry(self):
        app = supervisor.Supervisor("browser", "https://example.test/channel", [])
        app.session = "s"
        app.frame = "main"
        app.handle({"method": "Network.requestWillBeSent", "sessionId": "s",
                    "params": {"type": "Document", "requestId": "doc", "frameId": "main"}})
        app.handle({"method": "Network.responseReceived", "sessionId": "s",
                    "params": {"type": "Document", "requestId": "doc", "frameId": "main",
                               "response": {"status": 200}}})
        app.handle({"method": "Network.loadingFailed", "sessionId": "s",
                    "params": {"requestId": "doc", "errorText": "net::ERR_CONNECTION_RESET"}})
        self.assertIsNotNone(app.retry_at)


if __name__ == "__main__":
    unittest.main()
