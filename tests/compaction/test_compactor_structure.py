from __future__ import annotations

import asyncio

import pytest

from .conftest import golden_summary, load_fixture

FIXTURES = [
    "conversation_refactor.json",
    "conversation_debug.json",
    "conversation_long_tool.json",
]


@pytest.mark.asyncio
@pytest.mark.parametrize("fixture_name", FIXTURES)
async def test_compaction_summary_structure(fake_compactor, fixture_name: str) -> None:
    fixture_data = load_fixture(fixture_name)
    fixture = fake_compactor(
        history_entries=fixture_data.entries,
        responses=[golden_summary(fixture_data.meta)],
    )
    result = await fixture.compactor.run(
        session_id="session-1",
        branch_tip=fixture.history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )
    compaction_entry = fixture.history_store.entries(branch_tip=result.new_branch_tip)[-1]
    content = compaction_entry["message"]["content"]
    for section in ["## 用户目标", "## 进展", "## 关键决策", "## 下一步", "## 关键上下文"]:
        assert section in content
    assert result.archived_files
    for archived_file in result.archived_files:
        assert (fixture.session_dir / archived_file.relative_path).exists()
    # tokens_before / tokens_after 均来自同尺度 rough_estimate（见 compactor.py 注释）。
    # 阈值 0.8 等价于'压缩至少省下 20%'，对短会话 fixture 足够宽松
    assert result.tokens_after < result.tokens_before * 0.8
