from pathlib import Path

import pytest


@pytest.mark.parametrize(
    "config_path",
    (
        Path("cicd/Dockerfile"),
        Path("cicd/Dockerfile.release"),
        Path("scripts/check_pyarmor.sh"),
    ),
)
def test_runtime_resources_are_excluded_from_pyarmor(config_path: Path) -> None:
    content = config_path.read_text(encoding="utf-8")

    assert "--exclude '**/legacy_mcp_adapter.py'" in content
    assert "--exclude '**/solutions/builtin/*/skills/**'" in content
    assert "--exclude '**/tokenize/data/**'" in content


@pytest.mark.parametrize(
    "caller_path",
    (
        Path(".githooks/pre-commit"),
        Path(".github/workflows/ci.yml"),
        Path("local_check.sh"),
    ),
)
def test_pyarmor_callers_use_shared_script(caller_path: Path) -> None:
    content = caller_path.read_text(encoding="utf-8")

    assert "bash scripts/check_pyarmor.sh" in content


def test_pyarmor_config_changes_trigger_python_ci() -> None:
    workflow = Path(".github/workflows/ci.yml").read_text(encoding="utf-8")

    assert "- 'cicd/Dockerfile'" in workflow
    assert "- 'cicd/Dockerfile.release'" in workflow
    assert "- 'local_check.sh'" in workflow
    assert "- 'scripts/check_pyarmor.sh'" in workflow
    assert "- '.githooks/pre-commit'" in workflow
