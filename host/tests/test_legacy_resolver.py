from __future__ import annotations

import pytest

from blade_agent.host.solutions.legacy_resolver import (
    CorruptedSessionError,
    ResolvedTopLevel,
    resolve_for_create,
    resolve_for_db,
)


def test_resolve_for_db_maps_default_solution_id_to_plain_chat() -> None:
    assert resolve_for_db(solution_id="default", template_id=None) == ResolvedTopLevel(
        "solution", "general_chat"
    )


def test_resolve_for_db_rejects_both_ids() -> None:
    with pytest.raises(CorruptedSessionError):
        resolve_for_db(solution_id="default", template_id="vibe_coding")


@pytest.mark.parametrize("template_id", ["skill_editor", "vibe_coding", "unknown"])
def test_resolve_for_db_rejects_retired_or_unknown_templates(template_id: str) -> None:
    with pytest.raises(CorruptedSessionError, match="unknown template_id"):
        resolve_for_db(solution_id=None, template_id=template_id)


def test_resolve_for_db_defaults_to_plain_chat() -> None:
    assert resolve_for_db(solution_id=None, template_id=None) == ResolvedTopLevel(
        "solution", "general_chat"
    )


def test_resolve_for_create_maps_default_solution_id_to_plain_chat() -> None:
    assert resolve_for_create(
        solution_id="default",
        template_id=None,
        solution_ids=frozenset({"general_chat", "skill_editor"}),
    ) == ResolvedTopLevel("solution", "general_chat")


def test_resolve_for_create_requires_known_solution() -> None:
    with pytest.raises(ValueError, match="unknown solution_id"):
        resolve_for_create(
            solution_id="missing",
            template_id=None,
            solution_ids=frozenset({"default"}),
        )


def test_resolve_for_create_rejects_unknown_template_without_fallback() -> None:
    with pytest.raises(ValueError, match="unknown template_id"):
        resolve_for_create(
            solution_id=None,
            template_id="unknown",
            solution_ids=frozenset({"default"}),
        )


def test_resolve_for_create_defaults_to_general_chat_solution() -> None:
    assert resolve_for_create(
        solution_id=None,
        template_id=None,
        solution_ids=frozenset({"general_chat", "skill_editor"}),
    ) == ResolvedTopLevel("solution", "general_chat")


def test_resolve_for_create_requires_general_chat_solution() -> None:
    with pytest.raises(ValueError, match="required default solution is unavailable"):
        resolve_for_create(
            solution_id=None,
            template_id=None,
            solution_ids=frozenset({"skill_editor"}),
        )
