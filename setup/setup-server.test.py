#!/usr/bin/env python3
import errno
import fcntl
import os
from pathlib import Path
import pty
import select
import shlex
import subprocess
import tempfile
import time
import unittest


class SetupProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.bin = self.directory / "bin"
        self.bin.mkdir()

        source = Path(__file__).with_name("setup-server2.sh").read_text()
        source = source.replace(
            "APP_DIR=/var/www/displaynetworks",
            f"APP_DIR={shlex.quote(str(self.directory / 'app'))}",
            1,
        ).replace(
            'STATE_DIR=/var/lib/displaynetworks-setup',
            f"STATE_DIR={shlex.quote(str(self.directory / 'state'))}",
            1,
        )
        self.script = self.directory / "setup-server2.sh"
        self.script.write_text(source)
        self.mock("id", 'echo 0')
        self.mock("apt-get", '[[ "$*" != *update* ]] || sleep 1')
        self.mock("curl", "exit 1")
        self.mock(
            "rclone",
            """
case "$1" in
    obscure) echo obscured ;;
    --config)
        case "$3" in
            lsf) [[ "${FAIL_LOOKUP:-}" != 1 ]] || exit 1; echo backup_test.zip ;;
            copy) [[ "${FAIL_DOWNLOAD:-}" != 1 ]] || exit 1; touch "$5/backup_test.zip" ;;
            *) exit 1 ;;
        esac ;;
    *) exit 1 ;;
esac
""",
        )
        self.mock(
            "unzip",
            """
case "$1:$3" in
    -tq:) exit 0 ;;
    -p:format.txt) echo displaynetworks-lowdb-v2 ;;
    -p:app.env) cat "$FAKE_ENV" ;;
    *) exit 1 ;;
esac
""",
        )
        env_file = self.directory / "app.env"
        env_file.write_text(
            "".join(
                f'{key}="{value}"\n'
                for key, value in {
                    "DOMAIN": "example.test",
                    "TOKEN_SECRET": "token",
                    "REFRESH_TOKEN_SECRET": "refresh",
                    "APP_ADMIN_LOGIN_EMAIL": "admin@example.test",
                    "APP_ADMIN_LOGIN_PASSWORD": "password",
                    "APP_USER": "testuser",
                    "APP_PASSWORD": "password",
                    "SEND_EMAIL_HOST": "mail.example.test",
                    "SEND_EMAIL_PORT": "465",
                    "SEND_EMAIL_NAME": "test",
                    "SEND_EMAIL_ADDRESS": "test@example.test",
                    "SEND_EMAIL_PASSWORD": "password",
                    "BACKUP_TYPE": "ftp",
                    "BACKUP_HOST": "backup.example.test",
                    "BACKUP_USER": "user",
                    "BACKUP_PASSWORD": "password",
                    "BACKUP_FREQUENCY": "0 3 * * *",
                    "BACKUP_RETENTION": "10d",
                }.items()
            )
        )
        self.setup_values = {
            key: value.strip('"')
            for key, value in (line.split("=", 1) for line in env_file.read_text().splitlines())
        }
        self.env = os.environ.copy()
        for key in ("BACKUP_TYPE", "BACKUP_HOST", "BACKUP_USER", "BACKUP_PASSWORD"):
            self.env.pop(key, None)
        self.env.update(
            PATH=f"{self.bin}:{os.environ['PATH']}",
            FAKE_ENV=str(env_file),
        )

    def mock(self, name, body):
        command = self.bin / name
        command.write_text(f"#!/bin/bash\n{body}\n")
        command.chmod(0o755)

    def run_setup(self, mode, **env):
        master, slave = pty.openpty()
        started = time.monotonic()
        process = subprocess.Popen(
            ["bash", str(self.script), *([mode] if mode else [])],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env={**self.env, **env},
        )
        os.close(slave)
        self.addCleanup(os.close, master)
        self.addCleanup(lambda: process.kill() if process.poll() is None else None)
        output = bytearray()
        first_progress_at = None
        inputs_sent = False
        while True:
            self.assertLess(time.monotonic() - started, 10, "setup did not exit")
            ready, _, _ = select.select([master], [], [], 5)
            self.assertTrue(ready, "setup did not produce output or exit")
            try:
                data = os.read(master, 8192)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            output.extend(data)
            if first_progress_at is None and b"Checking package updates" in output:
                first_progress_at = time.monotonic() - started
            if not inputs_sent and b"rclone type" in output:
                os.write(master, b"ftp\nhost\nuser\npassword\n")
                inputs_sent = True
        process.wait(timeout=5)
        return process.returncode, bytes(output), first_progress_at

    def test_progress_starts_before_update_and_covers_recovery(self):
        status, output, first_progress_at = self.run_setup("recover")
        self.assertNotEqual(status, 0)  # Mocked DNS stops before host installation.
        self.assertIsNotNone(first_progress_at)
        self.assertLess(first_progress_at, 0.75)
        self.assertIn(b"  0%   Checking package updates", output)
        self.assertGreaterEqual(output.count(b"\x1b[s\r\x1b[48C"), 2)
        self.assertLess(output.index(b"Checking package updates"), output.index(b"rclone type"))
        prompt_transition = output[output.index(b"Package updates checked"):output.index(b"rclone type")]
        self.assertIn(b"\n", prompt_transition)
        for message in (
            b"Installing recovery dependencies",
            b"Finding latest backup",
            b"Downloading backup",
            b"Validating backup",
            b"Backup ready",
            b"Installing server",
        ):
            self.assertIn(message, output)
        self.assertNotIn(b"100%", output)

    def test_recovery_failure_is_visible(self):
        status, output, _ = self.run_setup("recover", FAIL_DOWNLOAD="1")
        self.assertNotEqual(status, 0)
        self.assertIn(b"error: failed to download backup.", output)
        self.assertNotIn(b"Backup ready", output)
        self.assertNotIn(b"100%", output)

    def test_recovery_sends_apt_output_to_log(self):
        self.mock(
            "apt-get",
            """
if [[ "$*" == *update* ]]; then
    sleep 1
else
    echo 'Reading package lists... Done'
    echo 'APT diagnostic' >&2
fi
""",
        )
        status, output, _ = self.run_setup("recover")
        self.assertNotEqual(status, 0)  # Mocked DNS stops before host installation.
        self.assertNotIn(b"Reading package lists... Done", output)
        self.assertNotIn(b"APT diagnostic", output)
        log = (self.directory / "state" / "error.log").read_text()
        self.assertIn("Reading package lists... Done", log)
        self.assertIn("APT diagnostic", log)

    def test_normal_setup_still_reaches_server_installation(self):
        status, output, _ = self.run_setup("", **self.setup_values)
        self.assertNotEqual(status, 0)
        self.assertIn(b"Checking package updates", output)
        self.assertIn(b"Preparing server", output)
        self.assertIn(b"Installing server", output)
        self.assertNotIn(b"Installing recovery dependencies", output)
        transition = output[output.index(b"Package updates checked"):output.index(b"Installing server")]
        self.assertNotIn(b"\n", transition)

    def test_recovery_retry_keeps_progress_on_one_line(self):
        self.run_setup("recover")
        status, output, _ = self.run_setup("recover")
        self.assertNotEqual(status, 0)  # Mocked DNS stops before host installation.
        transition = output[output.index(b"Package updates checked"):output.index(b"Installing server")]
        self.assertIn(b"Resuming installation", transition)
        self.assertNotIn(b"\n", transition)

    def test_retry_reuses_saved_configuration(self):
        status, _, _ = self.run_setup("", **self.setup_values)
        self.assertNotEqual(status, 0)
        config = self.directory / "state" / "config"
        original = config.read_text()
        changed = dict(self.setup_values, TOKEN_SECRET="different")
        status, output, _ = self.run_setup("", **changed)
        self.assertNotEqual(status, 0)
        self.assertIn(b"Resuming installation", output)
        self.assertEqual(config.read_text(), original)
        self.assertNotIn("different", original)

    def test_retry_rejects_a_different_mode(self):
        self.run_setup("", **self.setup_values)
        status, output, _ = self.run_setup("recover")
        self.assertNotEqual(status, 0)
        self.assertIn(b"original installation mode", output)

    def test_recovery_reuses_pinned_backup_after_download_failure(self):
        status, _, _ = self.run_setup("recover", FAIL_DOWNLOAD="1")
        self.assertNotEqual(status, 0)
        self.assertEqual(
            (self.directory / "state" / "backup.name").read_text(),
            "backup_test.zip\n",
        )
        status, output, _ = self.run_setup("recover", FAIL_LOOKUP="1")
        self.assertNotEqual(status, 0)  # Mocked DNS stops the installation.
        self.assertIn(b"Backup ready", output)
        self.assertTrue((self.directory / "state" / "backup.zip").exists())

    def test_restore_reuses_pinned_backup_after_download_failure(self):
        status, _, _ = self.run_setup("restore", FAIL_DOWNLOAD="1", **self.setup_values)
        self.assertNotEqual(status, 0)
        status, output, _ = self.run_setup("restore", FAIL_LOOKUP="1")
        self.assertNotEqual(status, 0)  # Mocked DNS stops the installation.
        self.assertIn(b"Resuming installation", output)
        self.assertTrue((self.directory / "state" / "backup.zip").exists())

    def test_retry_rejects_changed_backup(self):
        self.run_setup("recover")
        (self.directory / "state" / "backup.zip").write_bytes(b"changed")
        status, output, _ = self.run_setup("recover")
        self.assertNotEqual(status, 0)
        self.assertIn(b"saved backup has changed", output)

    def test_concurrent_setup_is_rejected(self):
        state = self.directory / "state"
        state.mkdir()
        with (state / "lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            status, output, _ = self.run_setup("", **self.setup_values)
        self.assertNotEqual(status, 0)
        self.assertIn(b"another setup is running", output)


class DatabaseResumeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.app = self.directory / "app"
        self.state = self.directory / "state"
        self.bin = self.directory / "bin"
        for directory in (self.app, self.state, self.bin):
            directory.mkdir()
        source = Path(__file__).with_name("setup-server2.sh").read_text()
        block = source.split('STAGE="database initialization"', 1)[1]
        block = block.split('STAGE="application service"', 1)[0]
        self.script = self.directory / "database.sh"
        self.script.write_text(
            'set -euo pipefail\n'
            'save_marker() { : > "$STATE_DIR/$1.tmp"; mv -f "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"; }\n'
            + block
        )
        self.mock("chown", "exit 0")
        self.mock(
            "sudo",
            """
for arg in "$@"; do
    case "$arg" in STAGED_DATABASE=*) stage=${arg#STAGED_DATABASE=} ;; esac
done
printf 'initialized database\\n' > "$stage"
""",
        )
        self.mock(
            "ln",
            """
/usr/bin/ln "$@"
if [[ "${FAIL_AFTER_LINK:-}" == 1 ]]; then exit 42; fi
""",
        )
        self.env = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "APP_DIR": str(self.app),
            "STATE_DIR": str(self.state),
            "APP_USER": "testuser",
            "APP_GROUP": "testgroup",
            "MODE": "fresh",
        }

    def mock(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/bash\nset -e\n{body}\n")
        path.chmod(0o755)

    def run_database(self, **env):
        return subprocess.run(
            ["bash", str(self.script)],
            env={**self.env, **env},
            text=True,
            capture_output=True,
            check=False,
        )

    def test_resume_after_database_link_does_not_replace_data(self):
        first = self.run_database(FAIL_AFTER_LINK="1")
        self.assertEqual(first.returncode, 42, first.stderr)
        database = self.app / "data" / "displaynetworks.jsonl"
        original = database.read_bytes()
        self.assertFalse((self.state / "database.done").exists())
        second = self.run_database()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(database.read_bytes(), original)
        self.assertTrue((self.state / "database.done").exists())

    def test_existing_database_without_provenance_is_not_overwritten(self):
        data = self.app / "data"
        data.mkdir()
        database = data / "displaynetworks.jsonl"
        database.write_text("existing data\n")
        result = self.run_database()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no setup provenance", result.stderr)
        self.assertEqual(database.read_text(), "existing data\n")

    def test_changed_staged_database_is_not_adopted(self):
        self.run_database(FAIL_AFTER_LINK="1")
        staged = self.app / "data" / ".setup-database.jsonl"
        staged.write_text("changed\n")
        result = self.run_database()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("staged database changed", result.stderr)


if __name__ == "__main__":
    unittest.main()
