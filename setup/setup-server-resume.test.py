#!/usr/bin/env python3
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import unittest
import zipfile


class SetupResumeIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = self.root / "app"
        self.state = self.root / "state"
        self.home = self.root / "home"
        self.bin = self.root / "bin"
        for path in (
            self.home / ".nvm", self.bin, self.root / "etc/nginx/sites-available",
            self.root / "etc/nginx/sites-enabled", self.root / "etc/fail2ban/jail.d",
            self.root / "etc/logrotate.d", self.root / "etc/apt/apt.conf.d",
            self.root / "usr/local/bin",
        ):
            path.mkdir(parents=True)
        (self.home / ".nvm/nvm.sh").write_text(
            'nvm() { [[ "${FAIL_NVM_AFTER_PM2:-}" != 1 || ! -f "$TEST_ROOT/pm2-started" ]]; }\n'
        )
        (self.root / "etc/os-release").write_text("VERSION_CODENAME=bookworm\n")

        self.values = {
            "DOMAIN": "example.test", "TOKEN_SECRET": "token",
            "REFRESH_TOKEN_SECRET": "refresh", "APP_ADMIN_LOGIN_EMAIL": "admin@example.test",
            "APP_ADMIN_LOGIN_PASSWORD": "admin-password", "APP_USER": "dn-test",
            "APP_PASSWORD": "app-password", "SEND_EMAIL_HOST": "mail.example.test",
            "SEND_EMAIL_PORT": "465", "SEND_EMAIL_NAME": "test",
            "SEND_EMAIL_ADDRESS": "mail@example.test", "SEND_EMAIL_PASSWORD": "mail-password",
            "BACKUP_TYPE": "ftp", "BACKUP_HOST": "backup.example.test",
            "BACKUP_USER": "backup-user", "BACKUP_PASSWORD": "backup-password",
            "BACKUP_FREQUENCY": "0 3 * * *", "BACKUP_RETENTION": "10d",
        }
        backup = self.root / "backup.zip"
        with zipfile.ZipFile(backup, "w") as archive:
            archive.writestr("format.txt", "displaynetworks-lowdb-v2\n")
            archive.writestr("database.jsonl", "restored database\n")
            archive.writestr("app.env", "".join(f'{key}="{value}"\n' for key, value in self.values.items()))
        release = self.root / "release.zip"
        with zipfile.ZipFile(release, "w") as archive:
            for name, content in {
                "dist/server/store.js": "",
                "dist/public/browser/index.html": "ok",
                "sys/backup.sh": "displaynetworks-lowdb-v2",
                "sys/restore.sh": "displaynetworks-lowdb-v2",
                "sys/update.sh": "",
                "sys/load-env.sh": "",
                "package.json": "{}",
                ".nvmrc": "26",
            }.items():
                archive.writestr(name, content)

        source = Path(__file__).with_name("setup-server2.sh").read_text()
        source = source.replace("APP_DIR=/var/www/displaynetworks", f"APP_DIR={shlex.quote(str(self.app))}", 1)
        source = source.replace("STATE_DIR=/var/lib/displaynetworks-setup", f"STATE_DIR={shlex.quote(str(self.state))}", 1)
        for path in ("/etc", "/var/www/html", "/var/lib/apt/lists", "/var/log", "/var/run", "/usr/local/bin"):
            source = source.replace(path, str(self.root / path.lstrip("/")))
        before, rest = source.split("check_domain_ip() {", 1)
        _, after = rest.split("\nTOTAL_STEPS=13", 1)
        source = before + "check_domain_ip() { return 0; }\n\nTOTAL_STEPS=13" + after
        self.script = self.root / "setup.sh"
        self.script.write_text(source)

        for command in ("apt-get", "nginx", "systemctl", "chown", "chgrp"):
            self.mock(command, "exit 0")
        self.mock(
            "certbot",
            'umask > "$TEST_ROOT/certbot-umask"; printf "%s\\n" "$*" >> "$TEST_ROOT/certbot-calls"; [[ "${FAIL_CERTBOT:-}" != 1 ]]',
        )
        self.mock("id", 'case "$1" in -u) echo 0 ;; -gn) echo dn-test ;; *) test -f "$TEST_ROOT/user" ;; esac')
        self.mock("useradd", 'touch "$TEST_ROOT/user"')
        self.mock("chpasswd", "cat >/dev/null")
        self.mock("getent", 'echo "dn-test:x:1000:1000::$HOME:/bin/bash"')
        self.mock("wget", 'cp "$FAKE_RELEASE" "$2"; [[ "${FAIL_DOWNLOAD:-}" != 1 ]]')
        self.mock(
            "curl",
            """
url="${@: -1}"
if [[ "$url" == *'/.well-known/acme-challenge/'* ]]; then
    [[ "${FAIL_CHALLENGE:-}" != 1 ]] || exit 22
    if [[ "${BAD_CHALLENGE_RESPONSE:-}" == 1 ]]; then echo wrong; exit 0; fi
    cat "$TEST_ROOT/var/www/html/.well-known/acme-challenge/${url##*/}"
else
    printf 403
fi
""",
        )
        self.mock("npm", "exit 0")
        self.mock(
            "install",
            'args=("$@"); count=${#args[@]}; cp "${args[count-2]}" "${args[count-1]}"; chmod 600 "${args[count-1]}"',
        )
        self.mock(
            "sudo",
            """
shift 3
export HOME="$FAKE_HOME"
while [[ "$1" == *=* ]]; do export "$1"; shift; done
if [[ "$1" == bash && "${2:-}" == -c ]]; then
    echo 'Nested bash -c is unsafe under sudo -i' >&2
    exit 1
fi
exec "$@"
""",
        )
        self.mock(
            "rclone",
            """
case "$1" in
    obscure) echo obscured ;;
    --config)
        case "$3" in
            lsf) echo backup_test.zip ;;
            copy) cp "$FAKE_BACKUP" "$5/backup_test.zip" ;;
            *) exit 1 ;;
        esac ;;
    *) exit 1 ;;
esac
""",
        )
        self.mock(
            "node",
            """
if [[ "$1" == --input-type=module && "$2" == -e ]]; then
    if [[ ! -e "$LOWDB_PATH" ]]; then printf 'fresh database\\n' > "$LOWDB_PATH"; fi
else
    exec "$REAL_NODE" "$@"
fi
""",
        )
        self.mock(
            "pm2",
            """
silent=false
if [[ "$1" == --silent ]]; then silent=true; shift; fi
case "$1" in
    ping)
        if [[ ! -f "$TEST_ROOT/pm2-daemon" ]]; then
            echo '----- PM2 first-run banner -----'
            touch "$TEST_ROOT/pm2-daemon"
        fi ;;
    jlist)
        if [[ ! -f "$TEST_ROOT/pm2-daemon" && "$silent" == false ]]; then
            echo '----- PM2 first-run banner -----'
        fi
        touch "$TEST_ROOT/pm2-daemon"
        if [[ "${INVALID_PM2_JSON:-}" == 1 ]]; then
            echo invalid-json
        elif [[ "${CONFLICT_PM2:-}" == 1 ]]; then
            echo '[{"name":"displaynetworks","pm2_env":{"pm_cwd":"/other","pm_exec_path":"/other/app.js"}}]'
        elif [[ -f "$TEST_ROOT/pm2-started" ]]; then
            printf '[{"name":"displaynetworks","pm2_env":{"pm_cwd":"%s","pm_exec_path":"%s/dist/server/app.js"}}]' "$APP_DIR" "$APP_DIR"
        else
            echo '[]'
        fi ;;
    start)
        touch "$TEST_ROOT/pm2-started"
        if [[ "${FAIL_AFTER_PM2_START:-}" == 1 ]]; then exit 1; fi ;;
    restart) touch "$TEST_ROOT/pm2-restarted" ;;
    save|startup) : ;;
    *) exit 1 ;;
esac
""",
        )
        self.mock(
            "crontab",
            """
if [[ "$1" == -l ]]; then
    if [[ -f "$TEST_ROOT/crontab" ]]; then cat "$TEST_ROOT/crontab"
    else echo 'no crontab for dn-test' >&2; exit 1; fi
else
    cp "$1" "$TEST_ROOT/crontab"
fi
""",
        )
        self.env = {
            **os.environ, **self.values,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "TEST_ROOT": str(self.root), "FAKE_HOME": str(self.home),
            "FAKE_BACKUP": str(backup), "FAKE_RELEASE": str(release),
            "REAL_NODE": shutil.which("node"),
        }

    def mock(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/bash\nset -e\n{body}\n")
        path.chmod(0o755)

    def run_setup(self, mode, **env):
        return subprocess.run(
            ["bash", str(self.script), *([mode] if mode else [])],
            env={**self.env, **env}, text=True, capture_output=True, timeout=30, check=False,
        )

    def assert_resume_after_service_start(self, mode):
        first = self.run_setup(mode, FAIL_AFTER_PM2_START="1")
        self.assertNotEqual(first.returncode, 0)
        self.assertIn("Setup failed during application service", first.stderr)
        self.assertIn(str(self.state / "error.log"), first.stderr)
        self.assertTrue((self.state / "database.done").exists(), first.stderr)
        database = self.app / "data/displaynetworks.jsonl"
        expected = "fresh database\n" if not mode else "restored database\n"
        self.assertEqual(database.read_text(), expected)
        second = self.run_setup(mode)
        log = (self.state / "error.log").read_text()
        self.assertEqual(second.returncode, 0, second.stderr + log)
        self.assertEqual(database.read_text(), expected)
        self.assertTrue((self.root / "pm2-restarted").exists())
        self.assertTrue((self.state / "complete").exists())
        self.assertEqual((self.root / "crontab").read_text().count("displaynetworks-setup"), 1)
        third = self.run_setup(mode)
        self.assertNotEqual(third.returncode, 0)
        self.assertIn("already completed", third.stderr)

    def test_resume_fresh(self):
        self.assert_resume_after_service_start("")

    def test_resume_restore(self):
        self.assert_resume_after_service_start("restore")

    def test_resume_recover(self):
        self.assert_resume_after_service_start("recover")

    def test_pm2_first_run_banner_is_not_parsed_as_json(self):
        result = self.run_setup("recover")
        log = (self.state / "error.log").read_text()
        self.assertEqual(result.returncode, 0, result.stderr + log)
        self.assertIn("PM2 first-run banner", log)
        self.assertTrue((self.root / "pm2-started").exists())
        self.assertTrue((self.state / "complete").exists())
        self.assertFalse((self.app / ".setup-pm2.json").exists())

    def test_conflicting_pm2_process_is_not_restarted(self):
        result = self.run_setup("recover", CONFLICT_PM2="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Conflicting PM2 process already exists", (self.state / "error.log").read_text())
        self.assertFalse((self.root / "pm2-started").exists())
        self.assertFalse((self.root / "pm2-restarted").exists())
        self.assertFalse((self.app / ".setup-pm2.json").exists())

    def test_invalid_pm2_process_list_fails_explicitly(self):
        result = self.run_setup("recover", INVALID_PM2_JSON="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("PM2 returned an invalid JSON process list", (self.state / "error.log").read_text())
        self.assertFalse((self.root / "pm2-started").exists())
        self.assertFalse((self.app / ".setup-pm2.json").exists())

    def test_retry_after_pm2_startup_nvm_failure(self):
        first = self.run_setup("recover", FAIL_NVM_AFTER_PM2="1")
        self.assertNotEqual(first.returncode, 0)
        self.assertIn("Setup failed during application service", first.stderr)
        self.assertTrue((self.root / "pm2-started").exists())
        self.assertFalse((self.state / "complete").exists())
        second = self.run_setup("recover")
        log = (self.state / "error.log").read_text()
        self.assertEqual(second.returncode, 0, second.stderr + log)
        self.assertTrue((self.root / "pm2-restarted").exists())
        self.assertTrue((self.state / "complete").exists())

    def test_retry_after_interrupted_release_download(self):
        first = self.run_setup("", FAIL_DOWNLOAD="1")
        self.assertNotEqual(first.returncode, 0)
        self.assertFalse((self.state / "release.zip").exists())
        second = self.run_setup("")
        log = (self.state / "error.log").read_text()
        self.assertEqual(second.returncode, 0, second.stderr + log)
        self.assertTrue((self.state / "complete").exists())

    def test_retry_after_certificate_command_failure(self):
        first = self.run_setup("", FAIL_CERTBOT="1")
        self.assertNotEqual(first.returncode, 0)
        self.assertTrue((self.state / "nginx.intent").exists())
        second = self.run_setup("")
        log = (self.state / "error.log").read_text()
        self.assertEqual(second.returncode, 0, second.stderr + log)
        calls = (self.root / "certbot-calls").read_text().splitlines()
        self.assertEqual(len(calls), 2)
        self.assertTrue(all("--keep-until-expiring" in call for call in calls))

    def test_retry_repairs_webroot_traversal_without_exposing_other_files(self):
        first = self.run_setup("recover", FAIL_CERTBOT="1")
        self.assertNotEqual(first.returncode, 0)
        root = self.root / "var/www/html"
        challenge = root / ".well-known/acme-challenge"
        directories = (root.parent, root, root / ".well-known", challenge)
        for directory in directories:
            directory.chmod(0o700)
        private_file = root / "private.txt"
        private_file.write_text("private")
        private_file.chmod(0o600)

        result = self.run_setup("recover")
        log = (self.state / "error.log").read_text()
        self.assertEqual(result.returncode, 0, result.stderr + log)
        for directory in directories:
            self.assertEqual(directory.stat().st_mode & 0o777, 0o711)
        self.assertEqual(private_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.root / "certbot-umask").read_text().strip(), "0022")
        self.assertEqual(list(challenge.glob("dn-setup-*")), [])

    def test_failed_challenge_probe_stops_before_certbot_and_can_resume(self):
        first = self.run_setup("recover", FAIL_CHALLENGE="1")
        self.assertNotEqual(first.returncode, 0)
        self.assertIn("challenge webroot verification", first.stderr)
        self.assertFalse((self.root / "certbot-calls").exists())
        challenge = self.root / "var/www/html/.well-known/acme-challenge"
        self.assertEqual(list(challenge.glob("dn-setup-*")), [])
        self.assertIn("nginx cannot serve the ACME challenge", (self.state / "error.log").read_text())

        second = self.run_setup("recover")
        log = (self.state / "error.log").read_text()
        self.assertEqual(second.returncode, 0, second.stderr + log)
        self.assertTrue((self.root / "certbot-calls").exists())

    def test_unexpected_challenge_response_stops_before_certbot(self):
        result = self.run_setup("recover", BAD_CHALLENGE_RESPONSE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "certbot-calls").exists())
        self.assertIn("unexpected response", (self.state / "error.log").read_text())

    def test_repairs_only_the_reported_corrupt_apt_index(self):
        lists = self.root / "var/lib/apt/lists"
        lists.mkdir(parents=True)
        corrupt = lists / "deb.debian.org_debian_dists_trixie_non-free-firmware_binary-amd64_Packages"
        unrelated = lists / "unrelated_Packages"
        corrupt.write_text("corrupt")
        unrelated.write_text("keep")
        self.mock(
            "apt-get",
            """
if [[ "$1" == -qq && "$2" == update ]]; then
    echo update >> "$TEST_ROOT/apt-calls"
    file="$TEST_ROOT/var/lib/apt/lists/deb.debian.org_debian_dists_trixie_non-free-firmware_binary-amd64_Packages"
    if [[ -f "$file" ]]; then
        printf 'E: Unable to parse package file %s (1)\\n' "$file" >&2
        echo 'E: The package cache file is corrupted' >&2
        exit 100
    fi
fi
""",
        )
        result = self.run_setup("recover")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(corrupt.exists())
        self.assertEqual(unrelated.read_text(), "keep")
        self.assertEqual((self.root / "apt-calls").read_text().splitlines(), ["update", "update"])
        self.assertNotIn("Removing corrupt cached package index:", result.stdout)
        self.assertNotIn("Package index update failed; retrying.", result.stdout)
        log = (self.state / "error.log").read_text()
        self.assertIn("Removing corrupt cached package index:", log)
        self.assertIn("Package index update failed; retrying.", log)
        self.assertIn("The package cache file is corrupted", log)

    def test_apt_errors_cannot_remove_other_files_or_symlinks(self):
        lists = self.root / "var/lib/apt/lists"
        lists.mkdir(parents=True)
        victim = lists.parent / "victim"
        victim.write_text("keep")
        link = lists / "linked_Packages"
        link.symlink_to(victim)
        self.mock(
            "apt-get",
            """
if [[ "$1" == -qq && "$2" == update ]]; then
    echo update >> "$TEST_ROOT/apt-calls"
    printf 'E: Unable to parse package file %s (1)\\n' "$TEST_ROOT/var/lib/apt/lists/../victim" >&2
    printf 'E: Unable to parse package file %s (1)\\n' "$TEST_ROOT/var/lib/apt/lists/linked_Packages" >&2
    exit 100
fi
""",
        )
        result = self.run_setup("recover")
        self.assertEqual(result.returncode, 100)
        self.assertEqual(victim.read_text(), "keep")
        self.assertTrue(link.is_symlink())
        self.assertEqual((self.root / "apt-calls").read_text().splitlines(), ["update", "update"])
        self.assertIn("Setup failed during package updates", result.stderr)

    def test_backup_dependency_failure_remains_visible_and_logged(self):
        self.mock(
            "apt-get",
            """
if [[ "$*" == *'install -y --fix-missing rclone unzip'* ]]; then
    echo 'E: package download failed' >&2
    exit 100
fi
""",
        )
        self.mock("sleep", "exit 0")
        result = self.run_setup("recover")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("apt-get install failed", result.stderr)
        self.assertIn("Setup failed during backup dependencies", result.stderr)
        self.assertIn(str(self.state / "error.log"), result.stderr)
        self.assertIn("E: package download failed", (self.state / "error.log").read_text())


if __name__ == "__main__":
    unittest.main()
