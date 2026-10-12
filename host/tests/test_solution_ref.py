from __future__ import annotations

import pytest

from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionRefError,
    hub_solution_ref_from_id,
    solution_ref_from_dict,
    solution_ref_from_external_id,
    solution_ref_from_json,
    solution_ref_manifest_id,
    solution_ref_scope_key,
    solution_ref_to_dict,
    solution_ref_to_json,
    session_solution_identity_from_json,
    session_solution_identity_to_json,
)


def test_solution_ref_round_trip_uses_stable_structured_json() -> None:
    ref = HubSolutionRef(org="acme", name="expense-review")

    assert solution_ref_to_dict(ref) == {
        "source": "hub",
        "org": "acme",
        "name": "expense-review",
    }
    assert solution_ref_to_json(ref) == (
        '{"name":"expense-review","org":"acme","source":"hub"}'
    )
    assert solution_ref_from_json(solution_ref_to_json(ref)) == ref
    assert solution_ref_manifest_id(ref) == "acme/expense-review"
    assert solution_ref_scope_key(ref) == "hub:acme/expense-review"


def test_builtin_solution_ref_has_no_org() -> None:
    ref = solution_ref_from_dict({"source": "builtin", "name": "general_chat"})

    assert ref == BuiltinSolutionRef(name="general_chat")
    assert solution_ref_manifest_id(ref) == "general_chat"
    assert solution_ref_scope_key(ref) == "builtin:general_chat"


@pytest.mark.parametrize(
    "value",
    ["expense-review", "", "acme/expense/review", "../expense-review"],
)
def test_hub_solution_ref_rejects_non_coordinate_with_positive_guidance(
    value: str,
) -> None:
    with pytest.raises(SolutionRefError) as exc_info:
        hub_solution_ref_from_id(value)

    message = str(exc_info.value)
    assert "组织/名称" in message
    assert "上传临时 Solution" in message


def test_external_id_accepts_only_builtin_or_full_hub_coordinate() -> None:
    builtins = frozenset({"general_chat", "skill_editor"})

    assert solution_ref_from_external_id("general_chat", builtin_names=builtins) == (
        BuiltinSolutionRef(name="general_chat")
    )
    assert solution_ref_from_external_id(
        "acme/expense-review",
        builtin_names=builtins,
    ) == HubSolutionRef(org="acme", name="expense-review")
    for invalid in ("default", "expense-review"):
        with pytest.raises(SolutionRefError):
            solution_ref_from_external_id(invalid, builtin_names=builtins)


def test_session_solution_identity_round_trip_keeps_snapshot_id_without_source() -> (
    None
):
    identity = SessionSolutionIdentity.from_snapshot("private-draft")

    encoded = session_solution_identity_to_json(identity)

    assert encoded == '{"solution_id":"private-draft","source_ref":null}'
    assert session_solution_identity_from_json(encoded) == identity


def test_session_solution_identity_rejects_hub_manifest_mismatch() -> None:
    with pytest.raises(SolutionRefError) as exc_info:
        SessionSolutionIdentity(
            solution_id="expense-review",
            source_ref=HubSolutionRef(org="acme", name="expense-review"),
        )

    assert "solution.yaml" in str(exc_info.value)
    assert "acme/expense-review" in str(exc_info.value)
