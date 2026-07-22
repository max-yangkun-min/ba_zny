from pathlib import Path

import pytest


@pytest.mark.parametrize(
    "config_path",
    (
        Path("cicd/Dockerfile"),
        Path("cicd/Dockerfile.release"),
        Path(".github/workflows/ci.yml"),
        Path("local_check.sh"),
    ),
)
def test_runtime_resources_are_excluded_from_pyarmor(config_path: Path) -> None:
    content = config_path.read_text(encoding="utf-8")

    assert "--exclude '**/legacy_mcp_adapter.py'" in content
    assert "--exclude '**/solutions/builtin/*/skills/**'" in content
    assert "--exclude '**/tokenize/data/**'" in content


def test_pyarmor_config_changes_trigger_python_ci() -> None:
    workflow = Path(".github/workflows/ci.yml").read_text(encoding="utf-8")

    assert "- 'cicd/Dockerfile'" in workflow
    assert "- 'cicd/Dockerfile.release'" in workflow
    assert "- 'local_check.sh'" in workflow
