"""High-risk Docker sandbox integration tests.

This file only covers scenarios that require a real Docker daemon and built
images, especially the paths most likely to regress under real container
lifecycle conditions:
- multi ``sandbox_type`` container isolation
- installing deps from read-only mounted skills
- deps cache isolation across cache keys
- orphan reaping grace/expiry behavior
"""

from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.engine import Engine
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.llm import EngineConfig
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import SkillKernel
from blade_agent.host.sandbox import DockerSandboxProvider
from blade_agent.server.app import create_app

pytestmark = pytest.mark.docker


class _StubLLM:
    default_model = "default-model"


def _docker_client():
    docker = pytest.importorskip("docker")
    try:
        client = docker.from_env()
        client.ping()
        return client
    except Exception as exc:  # pragma: no cover - environment dependent
        pytest.skip(f"Docker daemon unavailable: {exc}")


def _require_images(client, *image_names: str) -> None:
    missing: list[str] = []
    for image_name in image_names:
        try:
            client.images.get(image_name)
        except Exception:
            missing.append(image_name)
    if missing:  # pragma: no cover - environment dependent
        pytest.skip(f"Missing Docker images: {', '.join(missing)}")


def _session_containers(client, session_id: str):
    return client.containers.list(
        all=True,
        filters={"label": f"blade.session_id={session_id}"},
    )


def _force_remove_session_containers(client, session_id: str) -> None:
    for container in _session_containers(client, session_id):
        try:
            container.remove(force=True)
        except Exception:
            pass


@pytest.mark.asyncio
async def test_real_exec_recovers_after_container_is_stopped_outside_provider(
    tmp_path: Path,
) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")
    session_id = f"stopped-exec-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
        first = [
            chunk async for chunk in provider._execute_stream_with_docker(
                "true", cwd=".", timeout=10,
            )
        ]
        assert first[-1].exit_code == 0
        container = provider._containers["default"]
        await asyncio.to_thread(container.stop, timeout=0)
        # Make the stale-health window deterministic even on slow CI hosts.
        provider._health_cache[container.id] = (time.monotonic(), True)

        recovered = [
            chunk async for chunk in provider._execute_stream_with_docker(
                "printf recovered", cwd=".", timeout=10,
            )
        ]

        assert recovered[-1].exit_code == 0
        assert "recovered" in "".join(chunk.data for chunk in recovered if chunk.data)
    finally:
        await provider.disconnect()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_runtime_file_tools_share_container_filesystem_and_root_home(
    tmp_path: Path,
) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-files-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )
    runtime = LocalExecutionRuntime(workspace, provider=provider)
    container_workspace = provider.CONTAINER_SESSION_DIR

    try:
        home = await runtime.run_command("printf %s \"$HOME\"", cwd=container_workspace)
        assert home.exit_code == 0
        assert home.output == "/root"

        wrote_workspace = await runtime.run_command(
            f"printf workspace-ok > {container_workspace}/from-bash.txt",
            cwd=container_workspace,
        )
        assert wrote_workspace.exit_code == 0
        read_workspace = await runtime.read_file(f"{container_workspace}/from-bash.txt")
        assert read_workspace.content == "workspace-ok"

        wrote_root = await runtime.run_command(
            "printf root-ok > /root/from-bash.txt",
            cwd=container_workspace,
        )
        assert wrote_root.exit_code == 0
        read_root = await runtime.read_file("/root/from-bash.txt")
        assert read_root.content == "root-ok"

        await runtime.write_file(f"{container_workspace}/from-write.txt", "write-ok")
        checked_write = await runtime.run_command(
            f"cat {container_workspace}/from-write.txt",
            cwd=container_workspace,
        )
        assert checked_write.exit_code == 0
        assert checked_write.output == "write-ok"
    finally:
        await runtime.drop_session_async(session_id)
        _force_remove_session_containers(client, session_id)


def _write_pyproject_skill(skill_dir: Path, package_name: str, value: str) -> None:
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "pyproject.toml").write_text(
        f"""
[build-system]
requires = ["setuptools>=61"]
build-backend = "setuptools.build_meta"

[project]
name = "{package_name}"
version = "0.1.0"

[tool.setuptools.packages.find]
where = ["src"]
""".strip()
        + "\n",
        encoding="utf-8",
    )
    pkg_dir = skill_dir / "src" / package_name
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "__init__.py").write_text(
        f'VALUE = "{value}"\n',
        encoding="utf-8",
    )


def _write_skill(
    skills_dir: Path,
    dir_name: str,
    *,
    sandbox_type: str = "default",
    tools_py: str,
) -> Path:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        (
            f"---\nname: {dir_name}\ndescription: 测试技能\n"
            f"sandbox:\n  type: {sandbox_type}\n---\nbody\n"
        ),
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(tools_py, encoding="utf-8")
    return skill_dir


def _write_requirements_skill(skill_dir: Path, package_name: str, value: str) -> None:
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: reqskill\ndescription: 测试技能\nsandbox:\n  type: default\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        (
            "from langchain_core.tools import tool\n"
            f"from {package_name} import VALUE\n\n"
            "@tool(\"get_value\")\n"
            "def get_value() -> str:\n"
            "    \"\"\"Return installed package value.\"\"\"\n"
            "    return VALUE\n"
        ),
        encoding="utf-8",
    )
    vendor_root = skill_dir / "vendorpkg"
    vendor_root.mkdir(parents=True, exist_ok=True)
    (vendor_root / "pyproject.toml").write_text(
        (
            "[build-system]\n"
            'requires = ["setuptools>=61"]\n'
            'build-backend = "setuptools.build_meta"\n\n'
            "[project]\n"
            f'name = "{package_name}"\n'
            'version = "0.1.0"\n\n'
            "[tool.setuptools.packages.find]\n"
            'where = ["src"]\n'
        ),
        encoding="utf-8",
    )
    src_pkg = vendor_root / "src" / package_name
    src_pkg.mkdir(parents=True, exist_ok=True)
    (src_pkg / "__init__.py").write_text(f'VALUE = "{value}"\n', encoding="utf-8")


def _context(session_id: str, cwd: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(cwd),
        event_handler=None,
    )


async def _run_skill_tool(
    kernel: SkillKernel,
    skill_id: str,
    tool_name: str,
    args: dict,
    context: ToolCallContext,
) -> ToolResult:
    """模拟 blade skill run 的内核路径：解析 skill → 调用 _invoke_skill_tool。"""
    session_workspace = kernel._session_workspace(context)
    session_skill_root = kernel._session_skill_root(context, session_workspace)
    meta = await kernel._resolve_skill_async(skill_id, session_skill_root, context)
    assert meta is not None, f"skill not found: {skill_id}"
    return await kernel._invoke_skill_tool(
        meta=meta,
        skill_dir=Path(meta.md_path).parent,
        requested_skill_id=skill_id,
        tool_local_name=tool_name,
        tool_args=args,
        context=context,
    )


@pytest.mark.asyncio
async def test_real_full_lifecycle_with_multiple_sandbox_types(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-life-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
        await provider.start()
        assert provider._containers == {}
        assert _session_containers(client, session_id) == []

        default_result = await provider.execute_command(
            "echo default-ok",
            cwd=".",
            timeout=10,
            sandbox_type="default",
        )
        assert default_result.exit_code == 0
        assert "default-ok" in default_result.output

        pydata_result = await provider.execute_command(
            'python3 -c "import math; print(math.__name__)"',
            cwd=".",
            timeout=20,
            sandbox_type="python-data",
        )
        assert pydata_result.exit_code == 0
        assert "math" in pydata_result.output

        assert set(provider._containers) == {"default", "python-data"}
        containers = _session_containers(client, session_id)
        assert len(containers) == 2
        labels = {c.labels.get("blade.sandbox_type") for c in containers}
        assert labels == {"default", "python-data"}
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)

    assert _session_containers(client, session_id) == []


@pytest.mark.asyncio
async def test_real_foreground_cancel_stops_container_process_group(
    tmp_path: Path,
) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-cancel-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    marker = workspace / "still-running.txt"
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )

    async def consume() -> None:
        async for _chunk in provider.execute_stream(
            "while true; do printf x >> still-running.txt; sleep 0.02; done & wait",
            cwd=".",
            timeout=300,
        ):
            pass

    task = asyncio.create_task(consume())
    try:
        for _ in range(200):
            if marker.exists() and marker.stat().st_size > 0:
                break
            await asyncio.sleep(0.01)
        assert marker.exists() and marker.stat().st_size > 0

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        size_after_cancel = marker.stat().st_size
        await asyncio.sleep(0.2)
        assert marker.stat().st_size == size_after_cancel
        assert not list(provider._bg_logs_root.glob(".foreground-*"))
    finally:
        if not task.done():
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_workspace_bind_mount_preserves_existing_files_and_allows_updates(
    tmp_path: Path,
) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-workspace-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    probe = workspace / "probe.txt"
    probe.write_text("before\n", encoding="utf-8")

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
        read_result = await provider.execute_command(
            "cat probe.txt",
            cwd=".",
            timeout=10,
            sandbox_type="default",
        )
        assert read_result.exit_code == 0
        assert "before" in read_result.output

        write_result = await provider.execute_command(
            "python3 -c \"from pathlib import Path; Path('probe.txt').write_text('after\\n', encoding='utf-8')\"",
            cwd=".",
            timeout=10,
            sandbox_type="default",
        )
        assert write_result.exit_code == 0
        assert probe.read_text(encoding="utf-8") == "after\n"
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_pyproject_install_uses_requested_sandbox_type_only(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-pyproj-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    package_name = f"skillpkg_{uuid.uuid4().hex[:8]}"
    skill_dir = skills_root / "pkgskill"
    _write_pyproject_skill(skill_dir, package_name, "from-readonly-skill")

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
        backend_check = await provider.execute_command(
            'python3 -c "import setuptools.build_meta"',
            cwd=".",
            timeout=30,
            sandbox_type="python-data",
        )
        if backend_check.exit_code != 0:  # pragma: no cover - image dependent
            pytest.skip("python-data sandbox image is missing setuptools.build_meta")

        await provider.install_requirements(
            cache_key="builtin:pkgskill",
            sandbox_type="python-data",
            pyproject_path="/opt/blade/skills/pkgskill/pyproject.toml",
        )

        assert set(provider._containers) == {"python-data"}
        assert "default" not in provider._containers

        result = await provider.execute_command(
            f'python3 -c "import {package_name}; print({package_name}.VALUE)"',
            cwd=".",
            timeout=30,
            sandbox_type="python-data",
        )
        assert result.exit_code == 0
        assert "from-readonly-skill" in result.output
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_deps_cache_key_isolation_for_same_container(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-cache-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    empty_requirements = workspace / "empty-requirements.txt"
    empty_requirements.write_text("", encoding="utf-8")

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )
    container_workspace = provider.CONTAINER_SESSION_DIR

    try:
        await provider.install_requirements(
            cache_key="builtin:demo",
            sandbox_type="default",
            requirements_path=f"{container_workspace}/empty-requirements.txt",
        )
        await provider.install_requirements(
            cache_key="session:demo",
            sandbox_type="default",
            requirements_path=f"{container_workspace}/empty-requirements.txt",
        )

        entries = {
            (sandbox_type, cache_key)
            for _, _, sandbox_type, cache_key in provider._deps_installed
        }
        assert ("default", "builtin:demo") in entries
        assert ("default", "session:demo") in entries
        assert len(entries) == 2
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_reap_orphans_grace_and_expiry(tmp_path: Path) -> None:
    docker = pytest.importorskip("docker")
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    workspace = tmp_path / "workspace"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    now = time.time()
    recent_session = f"risk-recent-{uuid.uuid4().hex[:8]}"
    expired_session = f"risk-expired-{uuid.uuid4().hex[:8]}"

    recent = expired = None
    try:
        recent = client.containers.run(
            "blade-sandbox:default",
            command=["bash", "-lc", "sleep 999"],
            detach=True,
            labels={
                "blade.session_id": recent_session,
                "blade.sandbox_type": "default",
                "blade.last_active": str(now - 120),
            },
        )
        expired = client.containers.run(
            "blade-sandbox:default",
            command=["bash", "-lc", "sleep 999"],
            detach=True,
            labels={
                "blade.session_id": expired_session,
                "blade.sandbox_type": "default",
                "blade.last_active": str(now - 2100),
            },
        )

        await DockerSandboxProvider.reap_orphans(
            timeout_sec=1800,
            grace_period_sec=300,
        )

        recent.reload()
        assert recent.status == "running"

        with pytest.raises(docker.errors.NotFound):
            expired.reload()
    finally:
        for container in (recent, expired):
            if container is None:
                continue
            try:
                container.remove(force=True)
            except Exception:
                pass


def test_server_startup_reaps_expired_orphans(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    workspace = tmp_path / "workspace"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    session_id = f"risk-startup-reap-{uuid.uuid4().hex[:8]}"
    expired = None
    try:
        expired = client.containers.run(
            "blade-sandbox:default",
            command=["bash", "-lc", "sleep 999"],
            detach=True,
            labels={
                "blade.session_id": session_id,
                "blade.sandbox_type": "default",
                "blade.last_active": str(time.time() - 2100),
            },
        )
        assert _session_containers(client, session_id)

        monkeypatch.setenv("SANDBOX_IMAGE", "blade-sandbox:default")

        with TestClient(create_app(workspace=workspace, skills_path=skills_root)):
            pass

        assert _session_containers(client, session_id) == []
    finally:
        if expired is not None:
            try:
                expired.remove(force=True)
            except Exception:
                pass


@pytest.mark.asyncio
async def test_real_full_chain_run_skill_tool_uses_python_data_container(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-skill-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(
        skills_root,
        "numskill",
        sandbox_type="python-data",
            tools_py=(
                "import sys\n"
                "from pathlib import Path\n"
                "from langchain_core.tools import tool\n\n"
                "@tool(\"probe\")\n"
                "def probe() -> dict:\n"
                "    \"\"\"Return container execution facts.\"\"\"\n"
                "    import math\n"
                "    return {\n"
                '        "math": math.__name__,\n'
                '        "python": sys.executable,\n'
                '        "in_container": Path("/.dockerenv").exists(),\n'
                f'        "workspace_exists": Path("/root/智能助手工作空间/{session_id}").exists(),\n'
                '        "skill_mounted": Path("/opt/blade/skills/numskill/tools.py").exists(),\n'
                "    }\n"
            ),
        )

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )
    runtime = LocalExecutionRuntime(workspace, provider=provider)
    registry = SkillRegistry(skills_root, registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    try:
        result = await _run_skill_tool(
            kernel, "numskill", "probe", {},
            _context(session_id, workspace),
        )

        assert result.is_error is False
        payload = __import__("json").loads(result.output)
        data = payload["result"]
        assert data["math"] == "math"
        assert data["in_container"] is True
        assert data["workspace_exists"] is True
        assert data["skill_mounted"] is True
        assert "python-data" in provider._containers
        containers = _session_containers(client, session_id)
        labels = {c.labels.get("blade.sandbox_type") for c in containers}
        assert "python-data" in labels
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_full_chain_run_skill_tool_installs_requirements_txt(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-reqskill-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    package_name = f"reqpkg_{uuid.uuid4().hex[:8]}"
    session_skill_dir = workspace / ".agents" / "skills" / "reqskill"
    _write_requirements_skill(
        session_skill_dir,
        package_name,
        "installed-from-requirements",
    )
    (session_skill_dir / "requirements.txt").write_text(
        f"/root/智能助手工作空间/{session_id}/.agents/skills/reqskill/vendorpkg\n",
        encoding="utf-8",
    )

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )
    runtime = LocalExecutionRuntime(workspace, provider=provider)
    registry = SkillRegistry(skills_root, registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    try:
        backend_check = await provider.execute_command(
            'python3 -c "import setuptools.build_meta"',
            cwd=".",
            timeout=30,
            sandbox_type="default",
        )
        if backend_check.exit_code != 0:  # pragma: no cover - image dependent
            pytest.skip("default sandbox image is missing setuptools.build_meta")

        result = await _run_skill_tool(
            kernel, "reqskill", "get_value", {},
            _context(session_id, workspace),
        )

        assert result.is_error is False
        payload = __import__("json").loads(result.output)
        assert payload["result"] == "installed-from-requirements"
        assert any(
            sandbox_type == "default" and cache_key.startswith("session:reqskill:")
            for _, _, sandbox_type, cache_key in provider._deps_installed
        )
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_session_dir_injected_as_container_workspace(tmp_path: Path) -> None:
    """Verify that session_dir injected to skill is the container-visible workspace."""
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-inject-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(
        skills_root,
        "injskill",
        tools_py=(
            "from typing import Annotated\n"
            "from langchain_core.tools import InjectedToolArg, tool\n\n"
            "@tool(\"get_session_dir\")\n"
            "def get_session_dir(\n"
            "    session_dir: Annotated[str, InjectedToolArg],\n"
            ") -> str:\n"
            "    \"\"\"Return injected session_dir.\"\"\"\n"
            "    return session_dir\n"
        ),
    )

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id=session_id,
        skills_root=skills_root,
    )
    runtime = LocalExecutionRuntime(workspace, provider=provider)
    registry = SkillRegistry(skills_root, registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    try:
        result = await _run_skill_tool(
            kernel, "injskill", "get_session_dir", {},
            _context(session_id, workspace),
        )

        assert result.is_error is False
        payload = __import__("json").loads(result.output)
        assert payload["result"] == provider.CONTAINER_SESSION_DIR
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)


@pytest.mark.asyncio
async def test_real_engine_delete_session_async_removes_containers(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    skills_path = tmp_path / "skills"
    workspace = tmp_path / "workspace"
    skills_path.mkdir()
    workspace.mkdir()

    engine = Engine(
        skills_path,
        workspace,
        EngineConfig(
            model="test-model",
            sandbox_image="blade-sandbox:default",
        ),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("docker cleanup")
    user_workspace = engine.session_manager.user_workspace(session_id)

    runtime = engine._execution_runtime.runtime_for_session(session_id)
    try:
        result = await runtime.run_command("echo cleanup-ok", cwd=str(user_workspace))
        assert result.exit_code == 0
        assert _session_containers(client, session_id)

        deleted = await engine.delete_session_async(session_id)

        assert deleted is True
        assert _session_containers(client, session_id) == []
    finally:
        _force_remove_session_containers(client, session_id)
