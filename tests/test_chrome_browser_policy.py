"""Managed CLI entrypoints deny policy before Playwright, retries or daemon startup."""
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "builtin/clis/chrome-cli/chrome"


@pytest.mark.parametrize("arguments", [["tabs"], ["new", "https://example.invalid"], ["record", "status"], ["screenshot", "/tmp/unused.png", "--fresh"], ["_daemon"]])
def test_disabled_cli_never_starts_browser_or_daemon(tmp_path, arguments):
    (tmp_path / "browser.policy").write_text('{"enabled":false,"source":"global"}')
    sock = tmp_path / "cli.sock"
    env = {**os.environ, "BLADE_BROWSERD_SOCKET": str(tmp_path / "browser.sock"), "BLADE_CHROME_SOCK": str(sock)}
    result = subprocess.run([sys.executable, str(SCRIPT), *arguments], env=env, text=True, capture_output=True, timeout=5)
    assert result.returncode != 0
    assert "BROWSER_DISABLED" in result.stderr
    assert not sock.exists()


def test_idle_cli_daemon_exits_when_policy_is_disabled(tmp_path):
    policy = tmp_path / "browser.policy"
    policy.write_text('{"enabled":true,"source":"sandbox"}')
    sock = tmp_path / "cli.sock"
    env = {**os.environ, "BLADE_BROWSERD_SOCKET": str(tmp_path / "browser.sock"), "BLADE_CHROME_SOCK": str(sock)}
    process = subprocess.Popen([sys.executable, str(SCRIPT), "_daemon"], env=env)
    try:
        deadline = time.monotonic() + 3
        while not sock.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        assert sock.exists()
        replacement = tmp_path / "next"
        replacement.write_text('{"enabled":false,"source":"sandbox"}')
        replacement.replace(policy)
        assert process.wait(timeout=4) == 0
        assert not sock.exists()
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=3)
