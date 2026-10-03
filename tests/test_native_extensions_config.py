from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
BUILD_SCRIPT = REPO_ROOT / "scripts/build_native_extensions.py"


def _load_build_module():
    spec = importlib.util.spec_from_file_location(
        "build_native_extensions", BUILD_SCRIPT
    )
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


native_build = _load_build_module()


@pytest.mark.parametrize(
    ("path", "reason_fragment"),
    (
        ("core/src/blade_agent/core/__init__.py", "package bootstrap"),
        (
            "host/src/blade_agent/host/execution/langchain_runner.py",
            "sandbox runner",
        ),
        (
            "host/src/blade_agent/host/skills/legacy_mcp_adapter.py",
            "legacy MCP adapter",
        ),
        (
            "host/src/blade_agent/host/solutions/builtin/smart_bid/"
            "skills/bid_generate/tools.py",
            "builtin Skill",
        ),
        (
            "host/src/blade_agent/host/tokenize/data/deepseek-v4/"
            "encoding/encoding_dsv4.py",
            "tokenizer",
        ),
        (
            "server/src/blade_agent/server/scripts/gen_socket_types.py",
            "python -m",
        ),
        (
            "server/src/blade_agent/services/dev_license_unlock.py",
            "development-only",
        ),
        ("server/src/blade_agent/server/tests/test_app.py", "test source"),
    ),
)
def test_runtime_source_exclusions_are_explicit(
    path: str, reason_fragment: str
) -> None:
    reason = native_build.source_exclusion_reason(Path(path))

    assert reason is not None
    assert reason_fragment in reason


@pytest.mark.parametrize(
    "path",
    (
        "core/src/blade_agent/core/runtime/tool_arguments.py",
        "host/src/blade_agent/host/engine.py",
        "server/src/blade_agent/server/app.py",
        "server/src/blade_agent/services/license_client.py",
    ),
)
def test_core_host_and_server_modules_are_protected(path: str) -> None:
    assert native_build.source_exclusion_reason(Path(path)) is None


def test_builtin_cli_remains_plain_source_outside_protected_roots() -> None:
    cli_path = REPO_ROOT / "builtin" / "clis" / "langchain2cli" / "langchain2cli.py"

    assert cli_path.read_bytes().startswith(b"#!/usr/bin/env python3")
    modules, _ = native_build.discover_modules(REPO_ROOT)
    protected_paths = {module.repo_relative.as_posix() for module in modules}
    assert "builtin/clis/langchain2cli/langchain2cli.py" not in protected_paths


def test_discovery_covers_all_three_source_roots() -> None:
    modules, _ = native_build.discover_modules(REPO_ROOT)
    protected_paths = {module.repo_relative.as_posix() for module in modules}

    assert "core/src/blade_agent/core/runtime/tool_arguments.py" in protected_paths
    assert "host/src/blade_agent/host/engine.py" in protected_paths
    assert "server/src/blade_agent/server/app.py" in protected_paths
    assert "server/src/blade_agent/services/license_client.py" in protected_paths


def test_host_initializer_does_not_require_core_for_tokenizer_stage(
    tmp_path: Path,
) -> None:
    isolated_host = tmp_path / "blade_agent" / "host"
    isolated_host.mkdir(parents=True)
    shutil.copy2(
        REPO_ROOT / "host/src/blade_agent/host/__init__.py",
        isolated_host / "__init__.py",
    )
    isolated_tokenize = isolated_host / "tokenize"
    isolated_tokenize.mkdir()
    shutil.copy2(
        REPO_ROOT / "host/src/blade_agent/host/tokenize/client.py",
        isolated_tokenize / "client.py",
    )

    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import os, sys\n"
                "from pathlib import Path\n"
                "repo = Path(os.environ['BLADE_TEST_REPO_ROOT']).resolve()\n"
                "workspace_paths = {\n"
                "    str((repo / component / 'src').resolve())\n"
                "    for component in ('core', 'host', 'server')\n"
                "}\n"
                "sys.path[:] = [\n"
                "    item for item in sys.path\n"
                "    if not item or str(Path(item).resolve()) not in workspace_paths\n"
                "]\n"
                "from blade_agent.host.tokenize.client import TokenizerClientConfig\n"
                "assert TokenizerClientConfig().model == 'qwen3.5'\n"
            ),
        ],
        cwd=tmp_path,
        env={
            **os.environ,
            "BLADE_TEST_REPO_ROOT": str(REPO_ROOT),
            "PYTHONPATH": str(tmp_path),
        },
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "dockerfile",
    (Path("cicd/Dockerfile"), Path("cicd/Dockerfile.release")),
)
def test_docker_builds_native_modules_without_pyarmor(dockerfile: Path) -> None:
    content = (REPO_ROOT / dockerfile).read_text(encoding="utf-8")

    assert "python scripts/build_native_extensions.py" in content
    assert "--from cython==3.2.9" in content
    assert "--with setuptools==80.9.0" in content
    assert "pyarmor" not in content.lower()


def test_release_docker_context_keeps_native_build_script() -> None:
    dockerignore = (
        (REPO_ROOT / "cicd/Dockerfile.release.dockerignore")
        .read_text(encoding="utf-8")
        .splitlines()
    )

    script_dir_rule = dockerignore.index("!scripts/")
    script_rule = dockerignore.index("!scripts/build_native_extensions.py")
    assert script_dir_rule < script_rule


@pytest.mark.parametrize(
    "caller_path",
    (
        Path(".githooks/pre-commit"),
        Path(".github/workflows/ci.yml"),
        Path("local_check.sh"),
    ),
)
def test_native_extension_callers_use_shared_check(caller_path: Path) -> None:
    content = (REPO_ROOT / caller_path).read_text(encoding="utf-8")

    assert "bash scripts/check_native_extensions.sh" in content
    assert "check_pyarmor.sh" not in content


def test_native_build_changes_trigger_full_smoke_ci() -> None:
    workflow = (REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    native_filter = workflow.split("            native:\n", 1)[1].split(
        "            web:\n", 1
    )[0]

    assert "native: ${{ steps.filter.outputs.native }}" in workflow
    for path in (
        "cicd/Dockerfile",
        "cicd/Dockerfile.release",
        "cicd/Dockerfile.release.dockerignore",
        "core/src/**/__init__.py",
        "core/src/blade_agent/core/_native_compat.py",
        "host/src/**/__init__.py",
        "host/src/blade_agent/host/execution/langchain_runner.py",
        "host/src/blade_agent/host/skills/legacy_mcp_adapter.py",
        "host/src/blade_agent/host/solutions/builtin/**/skills/**",
        "host/src/blade_agent/host/tokenize/data/**",
        "server/src/**/__init__.py",
        "server/src/blade_agent/server/scripts/**",
        "scripts/build_native_extensions.py",
        "scripts/check_native_extensions.sh",
        "pyproject.toml",
        "uv.lock",
        ".githooks/pre-commit",
        ".github/workflows/app-image-release.yml",
        ".github/workflows/ci.yml",
        "local_check.sh",
    ):
        assert f"- '{path}'" in native_filter

    for broad_source_path in ("core/**", "host/**", "server/**", "tests/**"):
        assert f"- '{broad_source_path}'" not in native_filter

    assert (
        "if: needs.changes.outputs.python == 'true' || "
        "needs.changes.outputs.native == 'true'"
    ) in workflow
    assert "if: needs.changes.outputs.native == 'true'" in workflow
    assert "cicd/Dockerfile.release.dockerignore" in native_build.BUILD_CONFIG_PATHS


def test_verify_protected_passes_when_only_excluded_sources_remain(
    tmp_path: Path,
) -> None:
    root = tmp_path
    pkg = root / "core/src/blade_agent/core"
    pkg.mkdir(parents=True)
    (root / "host/src").mkdir(parents=True)
    (root / "server/src").mkdir(parents=True)
    # Only an excluded bootstrap source and a compiled extension remain.
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "events.cpython-312-x86_64-linux-gnu.so").write_text("", encoding="utf-8")

    native_build.verify_protected(root)


def test_verify_protected_fails_on_unprotected_source(tmp_path: Path) -> None:
    root = tmp_path
    pkg = root / "core/src/blade_agent/core"
    pkg.mkdir(parents=True)
    (root / "host/src").mkdir(parents=True)
    (root / "server/src").mkdir(parents=True)
    (pkg / "events.py").write_text("x = 1\n", encoding="utf-8")

    with pytest.raises(RuntimeError, match="protected module"):
        native_build.verify_protected(root)


def test_no_pyarmor_line_limit_remains_in_active_checks() -> None:
    paths = (
        REPO_ROOT / ".githooks/pre-commit",
        REPO_ROOT / "local_check.sh",
        REPO_ROOT / "scripts/check_native_extensions.sh",
    )

    for path in paths:
        content = path.read_text(encoding="utf-8")
        assert "1500" not in content
        assert "pyarmor" not in content.lower()


def test_release_image_does_not_ship_blade_cli_go_source() -> None:
    """Go 源码不能进运行时镜像。

    两个原因：源码没必要发出去（在最终阶段 rm 只是藏进后一层，前一层 blob 里还在），
    而且它留在 dist 旁边会让陈旧判定误判成"要重编"——运行时没有 Go，编不出来就返回
    None，沙盒直接拿不到 blade，还不报错。所以必须在产出那一层就剪掉。
    """
    for dockerfile in ("cicd/Dockerfile", "cicd/Dockerfile.release"):
        content = (REPO_ROOT / dockerfile).read_text(encoding="utf-8")
        copy_builtin = content.index("COPY builtin ./builtin\n")
        prune = content.index("RUN rm -rf builtin/clis/blade-cli")
        copy_binary = content.index("COPY --from=blade-cli-build /out/")
        assert copy_builtin < prune < copy_binary, f"{dockerfile}: 剪裁位置不对"
