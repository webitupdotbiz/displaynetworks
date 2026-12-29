#!/usr/bin/env python3
import errno
import fcntl
import io
import os
from pathlib import Path
import pty
import re
import select
import shlex
import subprocess
import tarfile
import tempfile
import time
import unittest


class DisplaySetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state = self.root / "state"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for directory in (
            "etc/apt/sources.list.d", "etc/network", "var/lib/apt/lists",
            "usr/share", "usr/local/bin", "usr/bin",
        ):
            (self.root / directory).mkdir(parents=True, exist_ok=True)
        (self.root / "usr/local/bin").chmod(0o755)
        for browser in ("chromium", "chromium-browser"):
            path = self.root / "usr/bin" / browser
            path.write_text("#!/bin/sh\nexit 0\n")
            path.chmod(0o755)
        self.sources = self.root / "etc/apt/sources.list"
        self.sources.write_text(
            "deb http://example.test/debian bookworm main # comment\n"
            "deb http://example.test/other bookworm contrib\n"
            "# deb http://example.test/disabled bookworm main\n"
        )
        self.deb822 = self.root / "etc/apt/sources.list.d/debian.sources"
        self.deb822.write_text("Types: deb\nComponents: main contrib # comment\n")
        (self.root / "etc/network/interfaces").write_text("allow-hotplug eth0\n")
        self.boot = self.root / "boot-id"
        self.boot.write_text("boot-one\n")

        source = Path(__file__).with_name("setup-display2.sh").read_text()
        source = source.replace(
            "STATE_DIR=/var/lib/displaynetworks-display-setup",
            f"STATE_DIR={shlex.quote(str(self.state))}", 1,
        )
        source = source.replace(
            "BOOT_ID_FILE=/proc/sys/kernel/random/boot_id",
            f"BOOT_ID_FILE={shlex.quote(str(self.boot))}", 1,
        )
        for path in ("/var/lib/apt/lists", "/etc", "/usr"):
            source = source.replace(path, str(self.root / path.lstrip("/")))
        self.script = self.root / "setup-display2.sh"
        self.script.write_text(source)
        self.release = self.root / "release.tar.gz"
        self.make_release()

        self.mock("id", """
if [[ "$1" == -u && $# == 1 ]]; then echo 0
elif [[ "$1" == -u ]]; then cat "$TEST_ROOT/user"
else test -f "$TEST_ROOT/user"
fi
""")
        self.mock("useradd", """
echo "$*" >> "$TEST_ROOT/useradd-calls"
echo 1001 > "$TEST_ROOT/user"
mkdir -p "$TEST_ROOT/home/kiosk"
[[ "${FAIL_AFTER_USER:-}" != 1 ]]
""")
        self.mock("getent", """
[[ "$1" == passwd ]]
echo "$2:x:$(cat "$TEST_ROOT/user"):1001::${TEST_HOME:-$TEST_ROOT/home/kiosk}:${TEST_SHELL:-/bin/bash}"
""")
        self.mock("apt-get", """
echo "$*" >> "$TEST_ROOT/apt-calls"
if [[ "$*" == *update* ]]; then
    [[ "${SLOW_UPDATE:-}" != 1 ]] || /bin/sleep 0.4
    if [[ "${HOLD_UPDATE:-}" == 1 ]]; then
        touch "$TEST_ROOT/update-running"
        /bin/sleep 1
    fi
    if [[ "${CORRUPT_INDEX:-}" == 1 && ! -f "$TEST_ROOT/update-failed" ]]; then
        touch "$TEST_ROOT/update-failed"
        echo "E: Unable to parse package file $TEST_ROOT/var/lib/apt/lists/broken (1)" >&2
        exit 1
    fi
fi
if [[ "$1" == install && "${*: -1}" == "${FAIL_PACKAGE:-never}" ]]; then
    echo "package install failed" >&2
    exit 1
fi
""")
        self.mock("dpkg", '[[ "$1" == --print-architecture ]] && echo "${TEST_ARCH:-amd64}"')
        self.mock("dpkg-query", """
if [[ $# == 2 ]]; then
    [[ "${FAIL_AUDIO_PACKAGE_QUERY:-}" != 1 ]] || { echo 'package database unavailable' >&2; exit 1; }
    if [[ "${TEST_AUDIO_STACK:-}" == pipewire ]]; then
        echo 'pipewire-pulse installed'
        [[ "${TEST_MEDIA_SESSION:-}" != 1 ]] || echo 'pipewire-media-session installed'
    fi
else
    [[ "${FAIL_VERIFY:-}" != 1 ]] && printf installed
fi
""")
        self.mock("lspci", '[[ "${FAIL_LSPCI:-}" != 1 ]] && echo "VGA: Intel Corporation graphics"')
        self.mock("systemctl", """
if [[ "$1" == get-default ]]; then echo graphical.target
elif [[ "$1" == is-enabled && "${DISABLE_DISPLAY_MANAGER:-}" == 1 ]]; then exit 1
fi
""")
        self.mock("reboot", 'echo reboot >> "$TEST_ROOT/reboots"; [[ "${FAIL_REBOOT:-}" != 1 ]]')
        self.mock("mv", """
/bin/mv "$@"
if [[ "${FAIL_AFTER_KIOSK_MOVE:-}" == 1 &&
      "${*: -1}" == "$TEST_ROOT/usr/local/bin/displaynetworks-kiosk.sh" ]]; then
    exit 42
fi
if [[ "${FAIL_AFTER_CONFIG_MOVE:-}" == 1 &&
      "${*: -1}" == "$TEST_ROOT/usr/share/displaynetworks/config.properties" ]]; then
    exit 42
fi
""")
        self.mock("sleep", "/bin/sleep 0.02")
        self.mock("curl", """
echo "$*" >> "$TEST_ROOT/curl-calls"
while [[ "$1" != -o ]]; do shift; done
if [[ "${FAIL_DOWNLOAD:-}" == 1 ]]; then
    echo partial > "$2"
    exit 22
fi
cp "$TEST_ROOT/release.tar.gz" "$2"
""")
        for name in ("update-initramfs", "dpkg-reconfigure"):
            self.mock(name, "exit 0")
        self.env = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "TEST_ROOT": str(self.root),
            "HOME": str(self.root / "home"),
            "APP_USER": "kiosk",
            "BROWSER_URL": "https://example.test/channel",
            "ROTATION": "left",
        }
        for key in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
                    "DBUS_SESSION_BUS_ADDRESS", "PULSE_SERVER", "PIPEWIRE_REMOTE"):
            self.env.pop(key, None)

    def make_release(self, names=("display-reboot.sh", "install-display-recovery.py", "kiosk-supervisor.py"),
                     contents={}):
        with tarfile.open(self.release, "w:gz") as archive:
            for name in names:
                data = contents.get(name, b"print('recovery installer called')\n")
                item = tarfile.TarInfo(f"setup/{name}")
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))

    def test_retries_failed_or_invalid_release_download(self):
        archive = self.state / "recovery.tar.gz"
        self.assertNotEqual(self.run_setup(FAIL_DOWNLOAD="1").returncode, 0)
        self.assertFalse(archive.exists())
        self.make_release(("install-display-recovery.py",))
        self.assertNotEqual(self.run_setup().returncode, 0)
        self.assertFalse(archive.exists())
        self.release.write_text("not an archive")
        self.assertNotEqual(self.run_setup().returncode, 0)
        self.assertFalse(archive.exists())
        self.make_release()
        self.assert_success(self.run_setup())
        self.assertEqual(archive.read_bytes(), self.release.read_bytes())
        self.assertIn("recovery installer called", (self.state / "error.log").read_text())

    def test_reuses_verified_release_and_rejects_changes(self):
        self.assertNotEqual(self.run_setup(FAIL_VERIFY="1").returncode, 0)
        self.assert_success(self.run_setup(FAIL_DOWNLOAD="1"))
        self.assertEqual(len((self.root / "curl-calls").read_text().splitlines()), 1)
        (self.state / "complete").unlink()
        self.make_release()
        archive = self.state / "recovery.tar.gz"
        archive.write_bytes(archive.read_bytes() + b"\0")
        self.assertNotEqual(self.run_setup().returncode, 0)
        self.assertIn("archive has changed", (self.state / "error.log").read_text())

    def mock(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/bash\nset -e\n{body}\n")
        path.chmod(0o755)

    def run_setup(self, **env):
        return subprocess.run(
            ["bash", str(self.script)], env={**self.env, **env},
            text=True, capture_output=True, timeout=15, check=False,
        )

    def assert_success(self, result):
        log = (self.state / "error.log").read_text() if (self.state / "error.log").exists() else ""
        self.assertEqual(result.returncode, 0, result.stderr + log)

    def mock_audio(self):
        self.mock("pactl", """
echo "$*" >> "$TEST_ROOT/pactl-calls"
case "$1" in
    get-default-sink)
        case "${AUDIO_MODE:-ready}" in
            no-device) echo auto_null ;;
            unavailable) echo 'audio server unavailable' >&2; exit 1 ;;
            delayed)
                if [[ ! -f "$TEST_ROOT/audio-ready" ]]; then
                    touch "$TEST_ROOT/audio-ready"
                    echo auto_null
                else
                    echo test-output
                fi ;;
            *) echo test-output ;;
        esac ;;
    set-sink-volume)
        [[ "${AUDIO_MODE:-}" != volume-fails ]] || { echo 'volume failed' >&2; exit 1; } ;;
    set-sink-mute) : ;;
    *) exit 1 ;;
esac
""")

    def run_audio_probe(self, **env):
        kiosk = (self.root / "usr/local/bin/displaynetworks-kiosk.sh").read_text()
        function = "configure_audio() {" + kiosk.split("configure_audio() {", 1)[1].split(
            "\n}\n\nconfigure_audio &", 1
        )[0] + "\n}\n"
        return subprocess.run(
            ["bash", "-c", function + "configure_audio\n"], env={**self.env, **env},
            text=True, capture_output=True, timeout=15, check=False,
        )

    def test_resume_after_account_creation_and_preserve_config(self):
        first = self.run_setup(FAIL_AFTER_USER="1")
        self.assertNotEqual(first.returncode, 0)
        saved = (self.state / "config").read_bytes()
        self.assertFalse((self.state / "user.uid").exists())
        second = self.run_setup(APP_USER="", BROWSER_URL="", ROTATION="")
        self.assert_success(second)
        self.assertEqual((self.state / "config").read_bytes(), saved)
        self.assertTrue((self.state / "complete").exists())
        self.assertIn("100%", second.stdout)

    def test_setup_installs_recovery_with_the_existing_setup_lock(self):
        helper = Path(__file__).with_name("install-display-recovery.py").read_text()
        helper = helper.replace(
            "/var/lib/displaynetworks-display-setup", str(self.state),
        ).replace("if os.geteuid() != 0:", "if False:")
        for path in ("/etc", "/usr"):
            helper = helper.replace(path, str(self.root / path.lstrip("/")))
        contents = {name: Path(__file__).with_name(name).read_bytes()
                    for name in ("kiosk-supervisor.py", "display-reboot.sh")}
        contents["install-display-recovery.py"] = helper.encode()
        self.make_release(contents=contents)
        self.mock("apt-config", 'echo "VALUE=\'false\'"')
        result = self.run_setup()
        self.assert_success(result)
        kiosk = (self.root / "usr/local/bin/displaynetworks-kiosk.sh").read_text()
        self.assertIn("kiosk-supervisor.py", kiosk)
        self.assertNotIn("/dev/tcp/1.1.1.1/53", kiosk)
        self.assertTrue((self.root / "etc/systemd/system/displaynetworks-reboot.timer").is_file())

    def test_failure_after_file_rename_resumes_without_overwriting(self):
        first = self.run_setup(FAIL_AFTER_KIOSK_MOVE="1")
        self.assertNotEqual(first.returncode, 0)
        kiosk = self.root / "usr/local/bin/displaynetworks-kiosk.sh"
        before = kiosk.read_bytes()
        second = self.run_setup()
        self.assert_success(second)
        self.assertEqual(kiosk.read_bytes(), before)

    def test_changed_managed_file_is_not_overwritten(self):
        self.run_setup(FAIL_AFTER_KIOSK_MOVE="1")
        kiosk = self.root / "usr/local/bin/displaynetworks-kiosk.sh"
        kiosk.write_text("external change\n")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(kiosk.read_text(), "external change\n")
        self.assertIn("Managed file differs", (self.state / "error.log").read_text())

    def test_interrupted_managed_kiosk_upgrade_resumes(self):
        first = self.run_setup(FAIL_AFTER_CONFIG_MOVE="1")
        self.assertNotEqual(first.returncode, 0)
        kiosk = self.root / "usr/local/bin/displaynetworks-kiosk.sh"
        old = kiosk.read_text() + "# earlier installer\n"
        kiosk.write_text(old)
        (self.state / "kiosk.candidate").write_text(old)
        interrupted = self.run_setup(FAIL_AFTER_KIOSK_MOVE="1")
        self.assertNotEqual(interrupted.returncode, 0)
        self.assertNotEqual(kiosk.read_text(), old)
        self.assertEqual((self.state / "kiosk.candidate").read_text(), old)
        self.assert_success(self.run_setup())
        self.assertEqual((self.state / "kiosk.candidate").read_text(), kiosk.read_text())

    def test_failure_after_config_rename_preserves_config_on_resume(self):
        first = self.run_setup(FAIL_AFTER_CONFIG_MOVE="1")
        self.assertNotEqual(first.returncode, 0)
        config = self.root / "usr/share/displaynetworks/config.properties"
        original = config.read_bytes()
        self.assert_success(self.run_setup())
        self.assertEqual(config.read_bytes(), original)

    def test_existing_unowned_config_is_preserved(self):
        directory = self.root / "usr/share/displaynetworks"
        directory.mkdir()
        directory.chmod(0o755)
        config = directory / "config.properties"
        config.write_text("existing configuration\n")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(config.read_text(), "existing configuration\n")
        self.assertFalse((self.state / "complete").exists())
        self.assertIn("Refusing to overwrite", (self.state / "error.log").read_text())

    def test_existing_account_is_used_without_modification(self):
        (self.root / "user").write_text("1001\n")
        result = self.run_setup(APP_USER="Debian.User", TEST_SHELL="/bin/zsh", TEST_HOME="/different/home")
        self.assert_success(result)
        self.assertEqual((self.root / "user").read_text(), "1001\n")
        self.assertFalse((self.root / "useradd-calls").exists())
        self.assertFalse((self.state / "user.intent").exists())
        self.assertEqual((self.state / "user.uid").read_text(), "1001\n")
        lightdm = self.root / "etc/lightdm/lightdm.conf.d/50-kiosk.conf"
        self.assertIn("autologin-user=Debian.User\n", lightdm.read_text())

    def test_existing_account_resumes_from_previously_rejected_state(self):
        (self.root / "user").write_text("1001\n")
        self.state.mkdir(mode=0o700)
        (self.state / "config").write_bytes(b"kiosk\0https://example.test/channel\0left\0")
        first = self.run_setup(FAIL_PACKAGE="xorg")
        self.assertNotEqual(first.returncode, 0)
        self.assertEqual((self.state / "user.uid").read_text(), "1001\n")
        self.assert_success(self.run_setup())
        self.assertFalse((self.root / "useradd-calls").exists())

    def test_changed_user_identity_is_rejected(self):
        (self.root / "user").write_text("1001\n")
        self.run_setup(FAIL_PACKAGE="xorg")
        (self.root / "user").write_text("1002\n")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("identity has changed", (self.state / "error.log").read_text())

    def test_removed_existing_account_is_not_recreated_on_resume(self):
        (self.root / "user").write_text("1001\n")
        self.run_setup(FAIL_PACKAGE="xorg")
        (self.root / "user").unlink()
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no longer exists", (self.state / "error.log").read_text())
        self.assertFalse((self.root / "useradd-calls").exists())

    def test_existing_root_uid_is_rejected(self):
        (self.root / "user").write_text("0\n")
        result = self.run_setup(APP_USER="other-root")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid application user identity", (self.state / "error.log").read_text())
        self.assertFalse((self.state / "user.uid").exists())

    def test_source_edits_are_idempotent_and_preserve_comments(self):
        self.run_setup(FAIL_PACKAGE="xorg")
        sources = self.sources.read_text()
        deb822 = self.deb822.read_text()
        self.assertIn("main  contrib non-free non-free-firmware # comment", sources)
        self.assertIn("Components: main contrib  non-free non-free-firmware # comment", deb822)
        self.run_setup(FAIL_PACKAGE="xorg")
        self.assertEqual(self.sources.read_text(), sources)
        self.assertEqual(self.deb822.read_text(), deb822)
        self.assertIn("# deb http://example.test/disabled bookworm main\n", sources)

    def test_corrupt_package_index_is_removed_and_update_retried(self):
        index = self.root / "var/lib/apt/lists/broken"
        index.write_text("corrupt")
        result = self.run_setup(CORRUPT_INDEX="1")
        self.assert_success(result)
        self.assertFalse(index.exists())
        self.assertIn("Package index update failed; retrying", (self.state / "error.log").read_text())

    def test_detects_hardware_only_after_pciutils_install(self):
        result = self.run_setup()
        self.assert_success(result)
        calls = (self.root / "apt-calls").read_text()
        self.assertIn("firmware-intel-misc", calls)
        self.assertNotIn("firmware-amd-graphics", calls)
        self.assertLess(calls.index("pciutils"), calls.index("firmware-intel-misc"))

    def test_hardware_detection_failure_is_not_silenced(self):
        result = self.run_setup(FAIL_LSPCI="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("hardware detection", result.stderr)
        self.assertFalse((self.state / "complete").exists())

    def test_package_failure_retries_then_resumes(self):
        first = self.run_setup(FAIL_PACKAGE="xorg")
        self.assertNotEqual(first.returncode, 0)
        self.assertNotIn("100%", first.stdout)
        self.assertEqual((self.root / "apt-calls").read_text().count(" xorg\n"), 3)
        self.assertIn("package install failed", (self.state / "error.log").read_text())
        self.assert_success(self.run_setup())

    def test_progress_advances_after_each_installed_package(self):
        result = self.run_setup()
        self.assert_success(result)
        installed = re.findall(r"(\d+)%[ \t]+Installed ([^\r\n]+)", result.stdout)
        packages = [
            "xorg", "lightdm", "ca-certificates", "apt-listchanges", "unclutter",
            "firmware-linux-free", "firmware-misc-nonfree", "python3", "curl", "chromium",
            "pulseaudio-utils", "pulseaudio",
            "firmware-intel-misc", "intel-media-va-driver", "xserver-xorg-video-intel",
            "libgl1-mesa-dri",
        ]
        self.assertEqual([name for _, name in installed], packages)
        percentages = [int(percent) for percent, _ in installed]
        self.assertTrue(all(left < right for left, right in zip(percentages, percentages[1:])))
        self.assertGreaterEqual(percentages[-1] - percentages[0], 40)
        all_percentages = [int(value) for value in re.findall(r"(\d+)%", result.stdout)]
        self.assertEqual(all_percentages, sorted(all_percentages))
        self.assertEqual(all_percentages[-1], 100)

    def test_failed_package_is_not_reported_as_installed(self):
        result = self.run_setup(FAIL_PACKAGE="lightdm")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Installed xorg", result.stdout)
        self.assertIn("Installing lightdm", result.stdout)
        self.assertNotIn("Installed lightdm", result.stdout)
        self.assertNotIn("100%", result.stdout)

    def test_progress_handles_multiple_detected_graphics_drivers(self):
        self.mock("lspci", 'printf "%s\\n" "VGA: AMD Radeon" "VGA: Intel Corporation"')
        result = self.run_setup()
        self.assert_success(result)
        installed = re.findall(r"(\d+)%[ \t]+Installed ([^\r\n]+)", result.stdout)
        percentages = [int(percent) for percent, _ in installed]
        self.assertEqual(len(installed), 21)
        self.assertIn("firmware-amd-graphics", [name for _, name in installed])
        self.assertTrue(all(left < right for left, right in zip(percentages, percentages[1:])))
        self.assertLess(percentages[-1], 100)

    def test_existing_pipewire_stack_is_preserved(self):
        result = self.run_setup(TEST_AUDIO_STACK="pipewire", TEST_MEDIA_SESSION="1")
        self.assert_success(result)
        calls = (self.root / "apt-calls").read_text()
        self.assertIn(" pulseaudio-utils\n", calls)
        self.assertIn(" pipewire-pulse\n", calls)
        self.assertNotIn(" pulseaudio\n", calls)
        self.assertNotIn(" wireplumber\n", calls)

    def test_audio_package_detection_failure_does_not_replace_existing_stack(self):
        result = self.run_setup(FAIL_AUDIO_PACKAGE_QUERY="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("package database unavailable", (self.state / "error.log").read_text())
        self.assertNotIn(" pulseaudio\n", (self.root / "apt-calls").read_text())

    def test_pipewire_installs_missing_session_manager(self):
        result = self.run_setup(TEST_AUDIO_STACK="pipewire")
        self.assert_success(result)
        calls = (self.root / "apt-calls").read_text()
        self.assertIn(" wireplumber\n", calls)
        self.assertNotIn(" pulseaudio\n", calls)

    def test_audio_waits_for_default_sink_then_sets_volume_before_unmuting(self):
        self.assert_success(self.run_setup())
        self.mock_audio()
        result = self.run_audio_probe(AUDIO_MODE="delayed")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = (self.root / "pactl-calls").read_text().splitlines()
        self.assertEqual(calls, [
            "get-default-sink", "get-default-sink",
            "set-sink-volume test-output 50%", "set-sink-mute test-output 0",
        ])

    def test_kiosk_continues_when_no_audio_device_is_available(self):
        self.assert_success(self.run_setup())
        self.mock_audio()
        self.mock("id", "echo 1001")
        self.mock("xset", "exit 0")
        self.mock("unclutter", "exit 0")
        self.mock("xrandr", 'echo "$*" >> "$TEST_ROOT/xrandr-calls"')
        kiosk = (self.root / "usr/local/bin/displaynetworks-kiosk.sh").read_text()
        kiosk = kiosk.replace('rm -rf "$HOME/.config/chromium/Default/Cache"', ":")
        kiosk = kiosk.replace(
            "configure_audio &\nwhile true; do",
            'configure_audio &\necho "browser started"\nwait || true\nexit 0\nwhile true; do',
            1,
        )
        probe = self.root / "kiosk-probe.sh"
        probe.write_text(kiosk)
        result = subprocess.run(
            ["bash", str(probe)], env={**self.env, "AUDIO_MODE": "no-device"},
            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertLess(result.stdout.index("browser started"), result.stdout.index("No default audio output found"))
        self.assertNotIn("set-sink-", (self.root / "pactl-calls").read_text())
        self.assertIn("-o left", (self.root / "xrandr-calls").read_text())

    def test_audio_service_failure_is_reported(self):
        self.assert_success(self.run_setup())
        self.mock_audio()
        result = self.run_audio_probe(AUDIO_MODE="unavailable")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("audio server unavailable", result.stderr)

    def test_audio_volume_failure_is_reported_without_unmuting(self):
        self.assert_success(self.run_setup())
        self.mock_audio()
        result = self.run_audio_probe(AUDIO_MODE="volume-fails")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("volume failed", result.stderr)
        self.assertNotIn("set-sink-mute", (self.root / "pactl-calls").read_text())

    def test_conflicting_resume_values_and_corrupt_state_are_rejected(self):
        self.run_setup(FAIL_PACKAGE="xorg")
        result = self.run_setup(BROWSER_URL="https://different.test")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("differ from", result.stderr)
        (self.state / "config").write_bytes(b"not valid")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid saved", result.stderr)

    def test_invalid_inputs_are_rejected_before_system_changes(self):
        for values in (
            {"APP_USER": "root"},
            {"APP_USER": "bad user"},
            {"ROTATION": "upside-down"},
            {"BROWSER_URL": "file:///tmp/file"},
            {"BROWSER_URL": "https://example.test/\nunsafe"},
        ):
            with self.subTest(values=values):
                result = self.run_setup(**values)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / "user").exists())

    def test_url_is_read_as_data_not_shell_code(self):
        marker = self.root / "executed"
        url = f"https://example.test/$(touch${{IFS}}{marker})?a=1&b=2"
        self.assert_success(self.run_setup(BROWSER_URL=url))
        kiosk = self.root / "usr/local/bin/displaynetworks-kiosk.sh"
        content = kiosk.read_text().split('until xset q', 1)[0]
        content = content.replace('if [[ "$(id -u)" -eq 0 ]]; then', 'if false; then')
        probe = self.root / "probe.sh"
        probe.write_text(content + '\nprintf "%s\\n" "$url"\n')
        result = subprocess.run(
            ["bash", str(probe)], env=self.env, text=True, capture_output=True, check=True,
        )
        self.assertEqual(result.stdout.strip(), url)
        self.assertFalse(marker.exists())

    def test_verification_failure_never_marks_complete(self):
        result = self.run_setup(FAIL_VERIFY="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("100%", result.stdout)
        self.assertFalse((self.state / "complete").exists())
        self.assert_success(self.run_setup())

    def test_disabled_lightdm_is_reported_and_can_be_retried(self):
        result = self.run_setup(DISABLE_DISPLAY_MANAGER="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.state / "complete").exists())
        self.assertIn("LightDM is not enabled", (self.state / "error.log").read_text())
        self.assert_success(self.run_setup())

    def test_arm_uses_chromium_browser(self):
        self.assert_success(self.run_setup(TEST_ARCH="armhf"))
        config = (self.root / "usr/share/displaynetworks/config.properties").read_text()
        self.assertIn(f"browser={self.root}/usr/bin/chromium-browser\n", config)

    def test_missing_boot_id_never_marks_complete(self):
        self.boot.write_text("")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("verification", result.stderr)
        self.assertIn("boot ID", (self.state / "error.log").read_text())
        self.assertNotIn("100%", result.stdout)
        self.assertFalse((self.state / "complete").exists())

    def test_reboot_failure_retries_only_reboot_and_completed_boot_is_refused(self):
        result = self.run_setup(FAIL_REBOOT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue((self.state / "complete").exists())
        calls = (self.root / "apt-calls").read_text()
        self.assert_success(self.run_setup())
        self.assertEqual((self.root / "apt-calls").read_text(), calls)
        self.assertEqual((self.root / "reboots").read_text().count("reboot"), 2)
        self.boot.write_text("boot-two\n")
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already completed", result.stderr)

    def test_concurrent_setup_is_rejected(self):
        self.state.mkdir(mode=0o700)
        with (self.state / "lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("another display setup", result.stderr)

    def test_interruption_releases_lock_and_allows_resume(self):
        process = subprocess.Popen(
            ["bash", str(self.script)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env={**self.env, "HOLD_UPDATE": "1"}, text=True,
        )
        self.addCleanup(lambda: process.kill() if process.poll() is None else None)
        deadline = time.monotonic() + 5
        while not (self.root / "update-running").exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue((self.root / "update-running").exists())
        process.terminate()
        _, stderr = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 143)
        self.assertIn("package sources and updates", stderr)
        self.assert_success(self.run_setup())

    def test_prompted_values_are_saved_and_used(self):
        env = dict(self.env)
        for key in ("APP_USER", "BROWSER_URL", "ROTATION"):
            env.pop(key)
        result = subprocess.run(
            ["bash", str(self.script)], env=env, input="kiosk\n\nright\n",
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assert_success(result)
        config = (self.root / "usr/share/displaynetworks/config.properties").read_text()
        self.assertIn("url=https://displaynet.works\nrotate=right\n", config)

    def test_progress_spinner_and_failure_on_terminal(self):
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        process = subprocess.Popen(
            ["bash", str(self.script)], stdin=slave, stdout=slave, stderr=slave,
            env={**self.env, "SLOW_UPDATE": "1", "FAIL_PACKAGE": "xorg"},
        )
        os.close(slave)
        self.addCleanup(lambda: process.kill() if process.poll() is None else None)
        output = bytearray()
        while True:
            ready, _, _ = select.select([master], [], [], 10)
            self.assertTrue(ready, "setup did not exit")
            try:
                data = os.read(master, 8192)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            output.extend(data)
        process.wait(timeout=5)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn(b"Preparing display", output)
        self.assertIn(b"\x1b[s\r\x1b[48C", output)
        self.assertIn(b"display packages", output)
        self.assertNotIn(b"100%", output)


if __name__ == "__main__":
    unittest.main()
