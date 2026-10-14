"""Regression coverage for deletion across shared mount boundaries."""

from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

from blade_agent.host.sessions import _workspace_cleanup as cleanup


def test_windows_branch_does_not_use_unix_flags(tmp_path, monkeypatch):
    windows_os = SimpleNamespace(**vars(cleanup.os))
    windows_os.name = "nt"
    windows_os.__dict__.pop("O_DIRECTORY", None)
    windows_os.__dict__.pop("O_NOFOLLOW", None)
    monkeypatch.setattr(cleanup, "os", windows_os)
    home = tmp_path / "home"
    (home / "nested").mkdir(parents=True)
    (home / "nested" / "private").write_text("remove")
    outside = tmp_path / "public"
    outside.mkdir()
    (outside / "sentinel").write_text("keep")
    (home / "link").symlink_to(outside, target_is_directory=True)
    assert cleanup.purge_workspace(home)
    assert not home.exists()
    assert (outside / "sentinel").read_text() == "keep"
    assert not cleanup.purge_workspace(home)


def test_nested_mounts_and_symlinks_are_preserved(tmp_path, monkeypatch):
    home = tmp_path / "home"
    share = home / "nested" / "shared"
    share.mkdir(parents=True)
    (share / "sentinel").write_text("shared")
    (share.parent / "private").write_text("remove")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sentinel").write_text("outside")
    (home / "link").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(cleanup, "_mount_points", lambda: {share})
    for _ in range(2):
        assert cleanup.purge_workspace(home)
        assert (share / "sentinel").read_text() == "shared"
        assert (outside / "sentinel").read_text() == "outside"
        assert list(share.parent.iterdir()) == [share]
        assert not (home / "link").exists()


def test_mountinfo_failure_aborts_before_deletion(tmp_path, monkeypatch):
    (tmp_path / "private").write_text("keep")

    def fail():
        raise OSError("mountinfo unavailable")

    monkeypatch.setattr(cleanup, "_mount_points", fail)
    with pytest.raises(OSError, match="mountinfo unavailable"):
        cleanup.purge_workspace(tmp_path)
    assert (tmp_path / "private").read_text() == "keep"


def test_home_symlink_is_rejected(tmp_path):
    home = tmp_path / "home"
    home.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(OSError):
        cleanup.purge_workspace(home)
    assert home.is_symlink()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux mountinfo")
def test_mountinfo_decodes_escaped_paths(monkeypatch):
    monkeypatch.setattr(
        Path, "read_text",
        lambda _: "1 0 0:1 / /home/共享\\040space\\134name rw - tmpfs tmpfs rw\n",
    )
    assert cleanup._mount_points() == {Path("/home/共享 space\\name")}


@pytest.mark.docker
def test_real_bind_mount_survives_repeated_purge():
    # Same-filesystem binds deliberately defeat a st_dev-only implementation.
    script = r'''
import subprocess
from pathlib import Path
from cleanup import purge_workspace
base = Path('/fixture')
source = base / 'shared source'
home = base / 'user'
other = base / 'other-user'
nested = home / 'personal' / '共享 space'
for path in (source, nested, other):
    path.mkdir(parents=True)
(source / 'sentinel').write_text('public data')
for target in (nested, other):
    subprocess.run(['mount', '--bind', str(source), str(target)], check=True)
assert home.stat().st_dev == nested.stat().st_dev
before = Path('/proc/self/mountinfo').read_text()
for _ in range(2):
    (home / 'personal' / 'private').write_text('remove')
    (home / 'notes').write_text('remove')
    assert purge_workspace(home)
    assert (source / 'sentinel').read_text() == 'public data'
    assert (nested / 'sentinel').read_text() == 'public data'
    assert (other / 'sentinel').read_text() == 'public data'
    assert list(home.iterdir()) == [nested.parent]
    assert list(nested.parent.iterdir()) == [nested]
    assert Path('/proc/self/mountinfo').read_text() == before
print('real bind mount: repeated purge preserved sentinel and both user mounts')
'''
    result = subprocess.run(
        [
            "docker", "run", "--rm", "--privileged", "--network=none",
            "--tmpfs", "/fixture", "-v", f"{cleanup.__file__}:/cleanup.py:ro",
            "-e", "PYTHONPATH=/", "python:3.12-bookworm", "python", "-c", script,
        ],
        capture_output=True, text=True, timeout=45,
    )
    assert result.returncode == 0, result.stdout + result.stderr
