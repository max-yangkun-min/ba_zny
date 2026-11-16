"""`scripts/check_required_revision.py` 自身的回归测试。

守卫脚本改坏的后果比 bug 本身更糟：它会在 CI 里安静地通过，然后 RequiredRevision
继续落后 Alembic head（#2341 / #2575 / #4510 都是这么发生的）。
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "check_required_revision.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("check_required_revision", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def guard(monkeypatch):
    module = _load_module()
    yield module
    # 每个用例都用 tmp 目录重建解析目标，防止用例之间互相污染。
    monkeypatch.undo()


def _write_revision(
    directory: Path, name: str, revision: str, down: str | None
) -> None:
    down_line = "down_revision = None" if down is None else f'down_revision = "{down}"'
    (directory / name).write_text(
        f'revision = "{revision}"\n{down_line}\nbranch_labels = None\ndepends_on = None\n',
        encoding="utf-8",
    )


def _point_at(monkeypatch, module, tmp_path: Path, required: str) -> None:
    versions = tmp_path / "versions"
    versions.mkdir()
    db_go = tmp_path / "db.go"
    db_go.write_text(
        f'package db\n\nconst RequiredRevision = "{required}"\n', encoding="utf-8"
    )
    monkeypatch.setattr(module, "VERSIONS_DIR", versions)
    monkeypatch.setattr(module, "DB_GO", db_go)


def test_current_repository_matches(guard) -> None:
    """仓库里的 RequiredRevision 必须已经等于 Alembic head——这个 bug 不该再复发。"""
    assert guard.main() == 0


def test_detects_stale_revision(guard, monkeypatch, tmp_path, capsys) -> None:
    _point_at(monkeypatch, guard, tmp_path, required="old")
    _write_revision(guard.VERSIONS_DIR, "a.py", "old", None)
    _write_revision(guard.VERSIONS_DIR, "b.py", "new", "old")

    assert guard.main() == 1
    assert "head is new" in capsys.readouterr().err


def test_accepts_current_revision(guard, monkeypatch, tmp_path) -> None:
    _point_at(monkeypatch, guard, tmp_path, required="new")
    _write_revision(guard.VERSIONS_DIR, "a.py", "old", None)
    _write_revision(guard.VERSIONS_DIR, "b.py", "new", "old")

    assert guard.main() == 0


def test_handles_typed_revision_annotations(guard, monkeypatch, tmp_path) -> None:
    """迁移文件允许写 `revision: str = "..."`，正则不能只认 `revision = "..."`。"""
    _point_at(monkeypatch, guard, tmp_path, required="typed")
    (guard.VERSIONS_DIR / "a.py").write_text(
        'revision: str = "typed"\ndown_revision: str | None = None\n', encoding="utf-8"
    )

    assert guard.main() == 0


def test_rejects_branched_heads(guard, monkeypatch, tmp_path) -> None:
    """两个 head 说明有未 merge 的迁移分支，此时无法判断该指向哪个。"""
    _point_at(monkeypatch, guard, tmp_path, required="a")
    _write_revision(guard.VERSIONS_DIR, "a.py", "a", None)
    _write_revision(guard.VERSIONS_DIR, "b.py", "b", None)

    with pytest.raises(SystemExit, match="exactly one alembic head"):
        guard.main()
