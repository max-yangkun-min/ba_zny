from __future__ import annotations

import runpy
from pathlib import Path

_ROOT_CONFTEST = runpy.run_path(str(Path(__file__).resolve().parents[1] / "conftest.py"))
_marker_expr_opts_in = _ROOT_CONFTEST["_marker_expr_opts_in"]


def test_marker_expr_opts_in_preserves_positive_marker_with_exclusion() -> None:
    assert _marker_expr_opts_in("docker and not e2e", frozenset({"docker"})) is True
    assert _marker_expr_opts_in("not e2e and docker", frozenset({"docker"})) is True


def test_marker_expr_opts_in_ignores_negated_marker_groups() -> None:
    assert _marker_expr_opts_in("not docker", frozenset({"docker"})) is False
    assert _marker_expr_opts_in("not (docker or e2e)", frozenset({"docker"})) is False
