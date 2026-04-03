"""High-risk Docker sandbox integration tests.

This file only covers scenarios that require a real Docker daemon and built
images, especially the paths most likely to regress under real container
lifecycle conditions:
- multi ``sandbox_type`` container isolation
- interactive roundtrip over Docker exec
- installing deps from read-only mounted skills
- deps cache isolation across cache keys
- orphan reaping grace/expiry behavior
"""

from __future__ import annotations

import asyncio
import time
import uuid
from pathlib import Path

import pytest

from blade_agent.core.sandbox import DockerSandboxProvider

pytestmark = pytest.mark.docker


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


@pytest.mark.asyncio
async def test_real_full_lifecycle_with_multiple_sandbox_types(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default", "blade-sandbox:python-data")

    session_id = f"risk-life-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image_prefix="blade-sandbox",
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
            'python3 -c "import numpy; print(numpy.__name__)"',
            cwd=".",
            timeout=20,
            sandbox_type="python-data",
        )
        assert pydata_result.exit_code == 0
        assert "numpy" in pydata_result.output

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
async def test_real_interactive_session_roundtrip(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default")

    session_id = f"risk-interact-{uuid.uuid4().hex[:8]}"
    workspace = tmp_path / "workspace" / session_id
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image_prefix="blade-sandbox",
        session_id=session_id,
        skills_root=skills_root,
    )

    async def _collect(session):
        chunks = []
        async for chunk in session:
            chunks.append(chunk)
        return chunks

    try:
        session = await provider.exec_interactive(
            'read line; echo "got:$line"',
            cwd=".",
            timeout=15,
        )
        collect_task = asyncio.create_task(_collect(session))
        await session.send_stdin("ping\n")
        chunks = await asyncio.wait_for(collect_task, timeout=10)
    finally:
        await provider.stop()
        _force_remove_session_containers(client, session_id)

    stdout = "".join(chunk.data for chunk in chunks if chunk.kind == "stdout")
    end_chunks = [chunk for chunk in chunks if chunk.kind == "end"]
    assert "got:ping" in stdout
    assert end_chunks
    assert end_chunks[-1].exit_code == 0


@pytest.mark.asyncio
async def test_real_pyproject_install_uses_requested_sandbox_type_only(tmp_path: Path) -> None:
    client = _docker_client()
    _require_images(client, "blade-sandbox:default", "blade-sandbox:python-data")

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
        image_prefix="blade-sandbox",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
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
        image_prefix="blade-sandbox",
        session_id=session_id,
        skills_root=skills_root,
    )

    try:
        await provider.install_requirements(
            cache_key="builtin:demo",
            sandbox_type="default",
            requirements_path="/workspace/empty-requirements.txt",
        )
        await provider.install_requirements(
            cache_key="session:demo",
            sandbox_type="default",
            requirements_path="/workspace/empty-requirements.txt",
        )

        entries = {
            (sandbox_type, cache_key)
            for _, sandbox_type, cache_key in provider._deps_installed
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
