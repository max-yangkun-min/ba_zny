"""Unit tests for WhatIfRerunService helpers.

Focuses on the three pieces whatif_rerun owns without actually running the
agent loop:
- prompt composition
- history entry deprecation pass-through
- step directory renaming
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

from blade_agent.host.orchestrator.whatif_rerun import WhatIfRerunService


def _make_service(session_manager: Any) -> WhatIfRerunService:
    return WhatIfRerunService(session_manager=session_manager)


def test_compose_whatif_prompt_contains_instruction_and_quotes() -> None:
    prompt = WhatIfRerunService._compose_whatif_prompt(
        3,
        [
            {
                "step_number": 3,
                "section_label": "核心结论",
                "content_snapshot": "载弹 48 发",
            }
        ],
        "如果变成 480 呢？",
    )
    # The "don't reuse old conclusions" instruction must be present
    assert "不要复用旧结论" in prompt
    assert "step3" in prompt
    # Quote content gets inlined under a [引用] block
    assert "[引用]" in prompt
    assert "载弹 48 发" in prompt
    assert "如果变成 480 呢？" in prompt


def test_compose_whatif_prompt_without_quotes_or_text() -> None:
    prompt = WhatIfRerunService._compose_whatif_prompt(5, [], "")
    assert "step5" in prompt
    assert "不要复用旧结论" in prompt
    # No [引用] block when quotes empty
    assert "[引用]" not in prompt


def test_mark_history_deprecated_passes_through(tmp_path: Path) -> None:
    calls: list[tuple[list[str], str]] = []

    class FakeStore:
        def mark_deprecated(self, entry_ids, reason):
            calls.append((list(entry_ids), reason))

    session_manager = SimpleNamespace(history_store=lambda sid: FakeStore())
    service = _make_service(session_manager)
    service._mark_history_deprecated("s1", ["e1", "e2", "e3"])

    assert calls == [(["e1", "e2", "e3"], "whatif_rerun")]


def test_mark_history_deprecated_noop_when_empty() -> None:
    # If the list is empty we must not even dereference the store hook
    session_manager = SimpleNamespace(
        history_store=lambda sid: (_ for _ in ()).throw(AssertionError("should not be called"))
    )
    service = _make_service(session_manager)
    service._mark_history_deprecated("s1", [])


def test_mark_history_deprecated_skips_stores_without_hook() -> None:
    class LegacyStore:
        pass

    session_manager = SimpleNamespace(history_store=lambda sid: LegacyStore())
    service = _make_service(session_manager)
    # Should not raise even though the store lacks mark_deprecated
    service._mark_history_deprecated("s1", ["e1"])


def test_rename_step_dirs_renames_only_from_step_onward(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    for n in (1, 2, 3, 4):
        (workspace / f"step{n}_demo").mkdir()
    # Also include a non-step dir to confirm it's left alone
    (workspace / "other").mkdir()

    session_manager = SimpleNamespace(sandbox_workspace_for_session=lambda sid: workspace)
    service = _make_service(session_manager)
    service._rename_step_dirs_deprecated("s1", from_step=3)

    remaining = sorted(p.name for p in workspace.iterdir() if not p.name.startswith("step"))
    assert remaining == ["other"]
    # step1/2 untouched
    assert (workspace / "step1_demo").is_dir()
    assert (workspace / "step2_demo").is_dir()
    # step3/4 renamed
    renamed = sorted(
        p.name for p in workspace.iterdir() if p.name.startswith("step3") or p.name.startswith("step4")
    )
    assert all(".deprecated_" in name for name in renamed)
    assert any(name.startswith("step3_demo.deprecated_") for name in renamed)
    assert any(name.startswith("step4_demo.deprecated_") for name in renamed)


def test_rename_step_dirs_handles_missing_workspace(tmp_path: Path) -> None:
    missing = tmp_path / "does-not-exist"
    session_manager = SimpleNamespace(sandbox_workspace_for_session=lambda sid: missing)
    service = _make_service(session_manager)
    # Must be a silent no-op, not raise
    service._rename_step_dirs_deprecated("s1", from_step=1)


def test_rename_step_dirs_no_clobber_on_repeated_rerun(tmp_path: Path) -> None:
    """Two rapid reruns within the same second should still both succeed."""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "step3_demo").mkdir()

    session_manager = SimpleNamespace(sandbox_workspace_for_session=lambda sid: workspace)
    service = _make_service(session_manager)
    service._rename_step_dirs_deprecated("s1", from_step=3)

    # Recreate to simulate agent producing new step3 outputs, then rerun again
    (workspace / "step3_demo").mkdir()
    service._rename_step_dirs_deprecated("s1", from_step=3)

    deprecated = sorted(
        p.name for p in workspace.iterdir() if p.name.startswith("step3_demo.deprecated_")
    )
    # Both renames must have landed; second one gets _1 suffix
    assert len(deprecated) == 2


def test_plan_apply_and_rollback_restores_history_and_dirs(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "step3_demo").mkdir()

    class FakeStore:
        def __init__(self) -> None:
            self.marked: list[str] = []

        def mark_deprecated(self, entry_ids, reason):
            self.marked.extend(str(item) for item in entry_ids)
            return list(entry_ids)

        def restore_deprecated(self, entry_ids, reason):
            for item in entry_ids:
                if item in self.marked:
                    self.marked.remove(item)
            return list(entry_ids)

    store = FakeStore()
    session_manager = SimpleNamespace(
        history_store=lambda sid: store,
        sandbox_workspace_for_session=lambda sid: workspace,
    )
    service = _make_service(session_manager)

    txn = service.plan(
        session_id="s1",
        from_step=3,
        quotes=[],
        user_text="如果目标换成 B 呢？",
        deprecate_entry_ids=["e1", "e2"],
    )
    txn.apply()

    assert store.marked == ["e1", "e2"]
    assert not (workspace / "step3_demo").exists()
    deprecated_dir = next(workspace.iterdir())
    assert ".deprecated_" in deprecated_dir.name

    rolled_back = txn.rollback()

    assert rolled_back is True
    assert store.marked == []
    assert (workspace / "step3_demo").is_dir()
