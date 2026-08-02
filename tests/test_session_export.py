"""会话导出：验证流式打包——边打包边产出、内存恒定、媒体文件不重复压缩。"""

from __future__ import annotations

import io
import os
import zipfile
from pathlib import Path

import pytest
from blade_agent.server.routes import _session_import_export
from blade_agent.server.routes._session_import_export import (
    _iter_session_export_zip,
    build_session_export_response,
)


class _FakeEngine:
    """最小 engine 替身，只提供 build_session_export_response 用到的两个方法。"""

    def __init__(self, sandbox: Path) -> None:
        self._sandbox = sandbox
        runtime_root = sandbox.parent / "runtime" / sandbox.name
        skill_root = runtime_root / "session-skills"
        skill_root.mkdir(parents=True, exist_ok=True)
        skill_root.joinpath(".sources.json").write_text("[]", encoding="utf-8")
        metadata_root = runtime_root / ".blade"
        metadata_root.mkdir(parents=True, exist_ok=True)
        self.session_manager = _FakeSessionManager(skill_root, metadata_root)

    def get_session_sandbox(self, _session_id: str) -> Path:
        # 真实实现里导出会取 sandbox 的 parent 作为 session 根目录
        return self._sandbox / "workspace"

    def get_session(self, _session_id: str):
        return None


class _FakeSessionManager:
    def __init__(self, skill_root: Path, metadata_root: Path) -> None:
        self._skill_root = skill_root
        self._metadata_root = metadata_root

    def blade_meta_dir(self, _session_id: str) -> Path:
        return self._metadata_root

    def sandbox_skill_root(self, _session_id: str) -> Path:
        return self._skill_root


def test_export_streams_zip_in_chunks_with_media_uncompressed(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-test"
    workspace = session_root / "workspace"
    workspace.mkdir(parents=True)
    workspace.joinpath("notes.md").write_text("hello world", encoding="utf-8")
    # 不可压缩内容，模拟视频文件；够大以产出多个分片
    workspace.joinpath("clip.mp4").write_bytes(os.urandom(2_000_000))

    chunks = list(
        _iter_session_export_zip(session_root, "0521-test", {"intent": "demo"})
    )

    # 流式：分多次产出，而不是一坨憋到最后
    assert len(chunks) > 1, "导出应边打包边分片产出"

    data = b"".join(chunks)
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.testzip() is None, "产出的 zip 应完整可解"
        infos = {info.filename: info for info in zf.infolist()}
        assert "0521-test/workspace/notes.md" in infos
        assert "0521-test/workspace/clip.mp4" in infos
        assert "0521-test/session_metadata.json" in infos
        # 媒体文件用 STORED，不浪费 CPU 做无效压缩
        assert infos["0521-test/workspace/clip.mp4"].compress_type == zipfile.ZIP_STORED
        # 文本文件仍走 DEFLATED
        assert (
            infos["0521-test/workspace/notes.md"].compress_type == zipfile.ZIP_DEFLATED
        )
        assert zf.read("0521-test/workspace/notes.md") == b"hello world"


def test_export_skips_ignored_dirs(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-ignore"
    workspace = session_root / "workspace"
    workspace.mkdir(parents=True)
    workspace.joinpath("keep.txt").write_text("keep", encoding="utf-8")
    node_modules = workspace / "node_modules"
    node_modules.mkdir()
    node_modules.joinpath("junk.js").write_text("junk", encoding="utf-8")

    data = b"".join(_iter_session_export_zip(session_root, "0521-ignore", {}))
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    assert any(n.endswith("workspace/keep.txt") for n in names)
    assert not any("node_modules" in n for n in names), "node_modules 应被排除"


def test_build_response_streams_and_sets_download_headers(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-resp"
    (session_root / "workspace").mkdir(parents=True)
    (session_root / "workspace" / "a.txt").write_text("a", encoding="utf-8")

    response = build_session_export_response(_FakeEngine(session_root), "0521-resp")

    assert response.media_type == "application/zip"
    assert "attachment" in response.headers["content-disposition"]
    # 流式响应不预先缓冲整包，因此不带 Content-Length
    assert "content-length" not in response.headers


def test_export_includes_frozen_session_skill_snapshot(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-skills"
    (session_root / "workspace").mkdir(parents=True)
    skill_root = tmp_path / "runtime" / "skills"
    (skill_root / "org" / "review").mkdir(parents=True)
    (skill_root / "org" / "review" / "SKILL.md").write_text(
        "# archived",
        encoding="utf-8",
    )

    data = b"".join(
        _iter_session_export_zip(
            session_root,
            "0521-skills",
            {},
            skill_snapshot_root=skill_root,
        )
    )

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert (
            zf.read("0521-skills/.blade/session-skills/org/review/SKILL.md")
            == b"# archived"
        )


def test_export_includes_solution_metadata_from_separate_runtime_root(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / "user-home" / "智能助手工作空间"
    session_root.mkdir(parents=True)
    metadata_root = tmp_path / "server-workspace" / "session-1" / ".blade"
    solution_snapshot = metadata_root / "session-solution"
    solution_snapshot.mkdir(parents=True)
    metadata_root.joinpath("session-setup.json").write_text(
        '{"solution_identity":{"solution_id":"org/demo"}}',
        encoding="utf-8",
    )
    solution_snapshot.joinpath("solution.yaml").write_text(
        "id: org/demo\n",
        encoding="utf-8",
    )

    data = b"".join(
        _iter_session_export_zip(
            session_root,
            "session-1",
            {},
            session_metadata_root=metadata_root,
        )
    )

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        assert zf.read("session-1/.blade/session-setup.json").startswith(
            b'{"solution_identity"'
        )
        assert (
            zf.read("session-1/.blade/session-solution/solution.yaml")
            == b"id: org/demo\n"
        )


def test_required_snapshot_root_cannot_be_missing(tmp_path: Path) -> None:
    session_root = tmp_path / "session"
    session_root.mkdir()

    with pytest.raises(RuntimeError, match="运行快照目录不存在"):
        b"".join(
            _iter_session_export_zip(
                session_root,
                "session",
                {},
                skill_snapshot_root=tmp_path / "missing-skills",
                require_solution_snapshot=True,
            )
        )


def test_required_snapshot_file_cannot_be_silently_skipped(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session"
    session_root.mkdir()
    skill_root = tmp_path / "skills"
    skill_root.mkdir()
    blocked = skill_root / "SKILL.md"
    blocked.write_text("# blocked", encoding="utf-8")
    real_open = Path.open

    def fake_open(self: Path, *args, **kwargs):
        if self == blocked:
            raise PermissionError("blocked snapshot")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", fake_open)

    with pytest.raises(RuntimeError, match="运行快照文件无法读取"):
        b"".join(
            _iter_session_export_zip(
                session_root,
                "session",
                {},
                skill_snapshot_root=skill_root,
                require_solution_snapshot=True,
            )
        )


def test_required_snapshot_tree_is_validated_before_streaming(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session"
    session_root.mkdir()
    session_root.joinpath("workspace.txt").write_text("workspace", encoding="utf-8")
    skill_root = tmp_path / "skills"
    blocked_directory = skill_root / "blocked"
    blocked_directory.mkdir(parents=True)
    real_scandir = os.scandir

    def fake_scandir(path: os.PathLike[str] | str):
        if Path(path) == blocked_directory:
            raise PermissionError("blocked snapshot directory")
        return real_scandir(path)

    monkeypatch.setattr(_session_import_export.os, "scandir", fake_scandir)
    stream = _iter_session_export_zip(
        session_root,
        "session",
        {},
        skill_snapshot_root=skill_root,
        require_solution_snapshot=True,
    )

    with pytest.raises(RuntimeError, match="运行快照无法读取"):
        next(stream)
