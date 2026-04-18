from __future__ import annotations

from pathlib import Path

from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig


class _StubLLM:
    default_model = "default-model"


def test_engine_startup_removes_orphan_archive_tmp_dirs(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    orphan_dir = workspace / "session-a" / "archive" / ".tmp-abcd12"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    (orphan_dir / "partial.json").write_text("{}", encoding="utf-8")

    kept_dir = workspace / "session-a" / "archive" / "kept-compaction"
    kept_dir.mkdir(parents=True, exist_ok=True)
    (kept_dir / "result.json").write_text("{}", encoding="utf-8")

    Engine(
        tmp_path / "skills",
        workspace,
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )

    assert not orphan_dir.exists()
    assert kept_dir.is_dir()
    assert (kept_dir / "result.json").read_text(encoding="utf-8") == "{}"
