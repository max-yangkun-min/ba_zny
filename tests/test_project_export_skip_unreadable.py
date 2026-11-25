"""导出打包：忽略目录剪枝 + 无法访问文件跳过留痕。

覆盖 docs/specs/260630-export-skip-unreadable/。
"""

from __future__ import annotations

import io
import tarfile
from pathlib import Path

import blade_agent.server.routes._project_import_export as ie
import pytest
from blade_agent.server.routes._project_import_export import (
    _add_dir_to_tar,
    _add_required_snapshot_dir_to_tar,
)


def _names(tf_bytes: bytes) -> set[str]:
    with tarfile.open(fileobj=io.BytesIO(tf_bytes), mode="r:gz") as tf:
        return set(tf.getnames())


def _clean_src(tmp_path: Path) -> Path:
    src = tmp_path / "src"
    src.mkdir()
    return src


def test_prunes_ignored_dirs(tmp_path: Path) -> None:
    """依赖和 PocketBase 运行态目录不被打包，且记入 pruned_dirs。"""
    src = _clean_src(tmp_path)
    (src / "main.py").write_text("print('hi')", encoding="utf-8")
    nm = src / "frontend" / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    (nm / "index.js").write_text("// dep", encoding="utf-8")
    git_objects = src / ".git" / "objects"
    git_objects.mkdir(parents=True)
    (git_objects / "private-object").write_text("git data", encoding="utf-8")
    pocketbase = src / "app" / ".pb"
    pocketbase.mkdir(parents=True)
    (pocketbase / "superuser.json").write_text("secret", encoding="utf-8")
    pb_data = src / "app" / "pb_data"
    pb_data.mkdir(parents=True)
    (pb_data / "data.db").write_text("private records", encoding="utf-8")
    migrations = src / "app" / "pb_migrations"
    migrations.mkdir(parents=True)
    (migrations / "schema.js").write_text("// schema", encoding="utf-8")
    stray = src / "stray"
    stray.mkdir()
    (stray / "pb_data").write_text("private records", encoding="utf-8")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        res = _add_dir_to_tar(tf, src, "root/project_files")

    names = _names(buf.getvalue())
    assert "root/project_files/main.py" in names
    assert not any("node_modules" in n for n in names)
    assert not any("/.git/" in n for n in names)
    assert not any("/.pb/" in n for n in names)
    assert not any("/pb_data/" in n for n in names)
    assert "root/project_files/stray/pb_data" not in names
    assert "root/project_files/app/pb_migrations/schema.js" in names
    assert res.file_count == 2
    assert any("node_modules" in p for p in res.pruned_dirs)
    assert any("/.pb" in p for p in res.pruned_dirs)
    assert any("/pb_data" in p for p in res.pruned_dirs)
    assert "root/project_files/stray/pb_data" in res.pruned_dirs


def test_prunes_runtime_names_case_insensitively(
    tmp_path: Path,
) -> None:
    src = _clean_src(tmp_path)
    (src / ".PB").mkdir()
    (src / ".PB" / "superuser.json").write_text("secret", encoding="utf-8")
    (src / "PB_DATA").mkdir()
    (src / "PB_DATA" / "data.db").write_text("private", encoding="utf-8")
    (src / "main.py").write_text("print('ok')", encoding="utf-8")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        result = _add_dir_to_tar(tf, src, "root/project_files")

    names = _names(buf.getvalue())
    assert names == {"root/project_files/main.py"}
    assert ie._count_files(src) == 1
    assert "root/project_files/.PB" in result.pruned_dirs
    assert "root/project_files/PB_DATA" in result.pruned_dirs


def test_unreadable_file_is_skipped_with_record(tmp_path: Path, monkeypatch) -> None:
    """is_file() 抛 OSError（模拟 WinError 1920）的文件被跳过且记录，不中断其余文件。"""
    src = _clean_src(tmp_path)
    (src / "good.txt").write_text("ok", encoding="utf-8")
    (src / "bad-link").write_text("placeholder", encoding="utf-8")

    real_is_file = Path.is_file

    def fake_is_file(self: Path) -> bool:
        if self.name == "bad-link":
            raise OSError("[WinError 1920] 系统无法访问此文件。")
        return real_is_file(self)

    monkeypatch.setattr(Path, "is_file", fake_is_file)

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        res = _add_dir_to_tar(tf, src, "root/project_files")

    names = _names(buf.getvalue())
    assert "root/project_files/good.txt" in names
    assert "root/project_files/bad-link" not in names
    assert res.file_count == 1
    assert len(res.skipped) == 1
    rec = res.skipped[0]
    assert rec["path"] == "root/project_files/bad-link"
    assert "1920" in rec["error"]


def test_symlink_target_recorded(tmp_path: Path) -> None:
    """跳过符号链接时，报告保留链接目标。"""
    src = _clean_src(tmp_path)
    target = src / "real.cjs"
    target.write_text("// real", encoding="utf-8")
    link = src / "tool"
    link.symlink_to(target.name)

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        res = _add_dir_to_tar(tf, src, "root/project_files")

    assert len(res.skipped) == 1
    rec = res.skipped[0]
    assert rec["reason"] == "symlink"
    assert rec["symlink_target"] == "real.cjs"


def test_missing_dir_is_reported_unreadable(tmp_path: Path) -> None:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        res = _add_dir_to_tar(tf, tmp_path / "nope", "root/project_files")
    assert res.file_count == 0
    assert res.skipped == [{
        "path": "root/project_files",
        "reason": "unreadable_directory",
        "error": "目录或文件不存在",
    }]
    assert res.readable is False
    assert res.pruned_dirs == []


def test_required_session_snapshot_cannot_be_silently_omitted(tmp_path: Path) -> None:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        with pytest.raises(RuntimeError, match="运行快照目录不存在"):
            _add_required_snapshot_dir_to_tar(
                tf,
                tmp_path / "missing-session-skills",
                "root/session/.blade/session-skills",
            )


def test_required_session_snapshot_rejects_skipped_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    snapshot = tmp_path / "session-skills"
    snapshot.mkdir()
    blocked = snapshot / "SKILL.md"
    blocked.write_text("# blocked", encoding="utf-8")
    real_is_file = Path.is_file

    def fake_is_file(self: Path) -> bool:
        if self == blocked:
            raise OSError("snapshot unreadable")
        return real_is_file(self)

    monkeypatch.setattr(Path, "is_file", fake_is_file)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        with pytest.raises(RuntimeError, match="无法完整导出"):
            _add_required_snapshot_dir_to_tar(
                tf,
                snapshot,
                "root/session/.blade/session-skills",
            )


@pytest.mark.parametrize("project_readable", [True, False])
def test_workspace_directory_failure_is_reported_in_export_sse(tmp_path, monkeypatch, project_readable):
    import json
    import queue
    from types import SimpleNamespace

    project = SimpleNamespace(
        id=1, user_id="user", name="Export", workspace_path="/root/project",
        description="", create_mode="",
    )
    project_path = tmp_path / "project"
    if project_readable:
        project_path.mkdir()
        (project_path / "readable.txt").write_text("ok", encoding="utf-8")
    store = SimpleNamespace(**{
        f"list_{name}": lambda _project_id: []
        for name in ("sessions", "agent_configs", "tasks", "all_task_events")
    })
    temp = tmp_path / "exports"
    monkeypatch.setattr(ie, "_export_dir", lambda: temp)
    messages = queue.Queue()

    ie._export_in_thread(
        None, store, project, False, ["/root/missing-assets"], lambda _: tmp_path, messages,
    )

    events = {}
    while (message := messages.get_nowait()) is not ie._SENTINEL:
        event, body, *_ = message.splitlines()
        events[event.removeprefix("event: ")] = json.loads(body.removeprefix("data: "))
    if project_readable:
        result = events["done"]
        assert result["workspace_failures"] == [
            {"directory": "missing-assets", "error": "目录或文件不存在"},
        ]
        archive, _ = ie._consume_download(result["download_token"])
        with tarfile.open(archive, "r:gz") as tf:
            report = json.load(tf.extractfile("Export-export/export_report.json"))
            assert report["skipped_files"][0]["directory"] == "missing-assets"
            assert report["skipped_files"][0]["reason"] == "unreadable_directory"
    else:
        assert "done" not in events
        assert "工作空间无法读取" in events["error"]["message"]
        assert {item["directory"] for item in events["error"]["workspace_failures"]} == {
            "project", "missing-assets",
        }
        assert not list(temp.iterdir())
