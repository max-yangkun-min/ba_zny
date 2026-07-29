from __future__ import annotations

import pytest
from jinja2 import StrictUndefined, TemplateNotFound, UndefinedError

from blade_agent.host.solutions import SolutionRenderContext, compile_template, render


def test_render_injects_expected_context() -> None:
    template = compile_template(
        (
            "{{ workspace_dir }}|{{ current_date }}|{{ user.email }}|{{ user.name }}|"
            "{{ session.id }}|{{ solution.id }}|{{ solution.name }}|"
            "{{ solution.version }}|{{ mode.id }}|{{ mode.name }}|{{ agent.is_child }}"
        ),
        name="test-template",
    )

    result = render(
        template,
        SolutionRenderContext(
            workspace_dir="/tmp/work",
            current_date="2026-05-06",
            user_email="user@example.com",
            user_name="User",
            session_id="sess-1",
            solution_id="default",
            solution_name="Default",
            solution_version="0.1.0",
            mode_id="executing",
            mode_name="Executing",
        ),
    )

    assert result == (
        "/tmp/work|2026-05-06|user@example.com|User|sess-1|"
        "default|Default|0.1.0|executing|Executing|False"
    )


def test_renderer_uses_strict_undefined() -> None:
    template = compile_template("{{ missing_value }}", name="strict-template")

    with pytest.raises(UndefinedError):
        render(template, SolutionRenderContext(workspace_dir="/tmp/work", current_date="2026-05-06"))

    assert template.environment.undefined is StrictUndefined


def test_include_is_disabled_by_base_loader() -> None:
    template = compile_template("{% include 'other.md.j2' %}", name="include-template")

    with pytest.raises(TemplateNotFound):
        render(template, SolutionRenderContext(workspace_dir="/tmp/work", current_date="2026-05-06"))
