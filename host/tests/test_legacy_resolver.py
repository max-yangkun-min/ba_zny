from __future__ import annotations

import logging

import pytest

from blade_agent.host.solutions.legacy_resolver import (
    CorruptedSessionError,
    ResolvedTopLevel,
    resolve_for_create,
    resolve_for_db,
)


def test_resolve_for_db_maps_default_solution_id_to_plain_chat() -> None:
    assert resolve_for_db(solution_id="default", template_id=None) == ResolvedTopLevel(
        "template", "default"
    )


def test_resolve_for_db_rejects_both_ids() -> None:
    with pytest.raises(CorruptedSessionError):
        resolve_for_db(solution_id="default", template_id="vibe_coding")


def test_resolve_for_db_maps_legacy_solution_templates() -> None:
    assert resolve_for_db(solution_id=None, template_id="skill_editor") == ResolvedTopLevel(
        "solution", "skill_editor"
    )


def test_resolve_for_db_keeps_existing_template_path() -> None:
    assert resolve_for_db(solution_id=None, template_id="vibe_coding") == ResolvedTopLevel(
        "template", "vibe_coding"
    )


def test_resolve_for_db_falls_back_for_unknown_template(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING)

    assert resolve_for_db(solution_id=None, template_id="unknown") == ResolvedTopLevel(
        "template", "default"
    )

    assert "unknown template_id=unknown" in caplog.text


def test_resolve_for_db_defaults_to_plain_chat() -> None:
    assert resolve_for_db(solution_id=None, template_id=None) == ResolvedTopLevel(
        "template", "default"
    )


def test_resolve_for_create_maps_default_solution_id_to_plain_chat() -> None:
    assert resolve_for_create(
        solution_id="default",
        template_id=None,
        solution_ids=frozenset({"skill_editor"}),
    ) == ResolvedTopLevel("template", "default")


def test_resolve_for_create_requires_known_solution() -> None:
    with pytest.raises(ValueError, match="unknown solution_id"):
        resolve_for_create(
            solution_id="missing",
            template_id=None,
            solution_ids=frozenset({"default"}),
        )


def test_resolve_for_create_maps_legacy_template_to_solution() -> None:
    assert resolve_for_create(
        solution_id=None,
        template_id="skill_editor",
        solution_ids=frozenset({"default", "skill_editor"}),
    ) == ResolvedTopLevel("solution", "skill_editor")


def test_resolve_for_create_rejects_unknown_template_without_fallback() -> None:
    with pytest.raises(ValueError, match="unknown template_id"):
        resolve_for_create(
            solution_id=None,
            template_id="unknown",
            solution_ids=frozenset({"default"}),
        )


def test_resolve_for_create_defaults_to_plain_chat() -> None:
    assert resolve_for_create(
        solution_id=None,
        template_id=None,
        solution_ids=frozenset({"skill_editor"}),
    ) == ResolvedTopLevel("template", "default")
