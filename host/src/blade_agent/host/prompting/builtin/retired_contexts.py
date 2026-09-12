"""Tombstones for the Context identities that existed before the atom split.

A session that was created before the split still has the old mixed snapshots
in its visible history, under contribution names nothing registers any more.
The projector only walks the current contributions, so without these entries
those snapshots would stay model-visible forever and could never be retracted —
even after the user deletes the instruction file they quote.

Registering them as always-``Absent`` contributions reuses the existing
``Absent`` → ``removed`` path: the projector appends one removal marker the
first time it sees an old entry, and does nothing at all for sessions that
never had one. No history is rewritten; a marker is appended, which is what
append-only allows.

This is one-off migration code. Once no live session predates the split, the
whole module and its registration can go.
"""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import Absent, AssembleContext, ContextResult

# 拆分前的 contribution 名。投影器按 contribution 名找旧条目，所以这里必须
# 逐字用当时的名字，不能改成新的原子名。
# `agent-instructions-chat-project` 是聊天项目改名分组之前的名字，同一个道理：
# 旧会话按旧名发过的快照必须能被撤回。
RETIRED_CONTRIBUTION_NAMES = (
    "agent-instructions",
    "runtime-context",
    "workspace-context",
    "agent-instructions-chat-project",
)


def _render_retired(_context: AssembleContext) -> ContextResult:
    return Absent()


def register_prompt_sections(registry: PromptRegistry) -> None:
    # 排在所有现役原子之前：撤回标记先出现，后面才是新的快照。
    for offset, name in enumerate(RETIRED_CONTRIBUTION_NAMES):
        registry.context(name=name, order=10 + offset, render=_render_retired)
