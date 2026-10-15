"""Skill uploads must use the Sandbox Service's relative-string ordering."""

import hashlib
import io
import tarfile
from pathlib import Path

from blade_agent.host.sandbox._builtin_skill_push import _build_tar, _builtin_fingerprint


def test_fingerprint_matches_uploaded_files_in_go_path_order(tmp_path: Path) -> None:
    for name in ("a/child.md", "a.txt", "z.md", "中文/说明.md"):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name, encoding="utf-8")

    # Reproduce the receiver's sort after extracting the transmitted archive,
    # independently of pathlib's component ordering used by the old sender.
    digest = hashlib.sha256()
    with tarfile.open(fileobj=io.BytesIO(_build_tar(tmp_path))) as archive:
        for entry in sorted(archive.getmembers(), key=lambda member: member.name):
            digest.update(entry.name.encode("utf-8"))
            source = archive.extractfile(entry)
            assert source is not None
            digest.update(source.read())
    assert _builtin_fingerprint(tmp_path) == digest.hexdigest()
