"""会话导出：验证流式打包——边打包边产出、内存恒定、媒体文件不重复压缩。"""

from __future__ import annotations

import io
import os
import zipfile
from pathlib import Path

from blade_agent.server.routes._session_import_export import (
    _iter_session_export_zip,
    build_session_export_response,
)


class _FakeEngine:
    """最小 engine 替身，只提供 build_session_export_response 用到的两个方法。"""

    def __init__(self, sandbox: Path) -> None:
        self._sandbox = sandbox

    def get_session_sandbox(self, _session_id: str) -> Path:
        # 真实实现里导出会取 sandbox 的 parent 作为 session 根目录
        return self._sandbox / "workspace"

    def get_session(self, _session_id: str):
        return None


def test_export_streams_zip_in_chunks_with_media_uncompressed(tmp_path: Path) -> None:
    session_root = tmp_path / "0521-test"
    workspace = session_root / "workspace"
    workspace.mkdir(parents=True)
    workspace.joinpath("notes.md").write_text("hello world", encoding="utf-8")
    # 不可压缩内容，模拟视频文件；够大以产出多个分片
    workspace.joinpath("clip.mp4").write_bytes(os.urandom(2_000_000))

    chunks = list(_iter_session_export_zip(session_root, "0521-test", {"intent": "demo"}))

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
        assert infos["0521-test/workspace/notes.md"].compress_type == zipfile.ZIP_DEFLATED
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
