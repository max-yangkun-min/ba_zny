"""Sleeping-container swaps, including real Docker's wake/delete arbitration."""

from __future__ import annotations

import asyncio
import threading
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import docker
import pytest

from blade_agent.host.sandbox._docker_reaper import _reap_containers
from blade_agent.host.sandbox._docker_upgrade import local_upgrade_target, upgrade_sleeping_container


def sleeping_container():
    labels = {"blade.user_id": "upgrade-test", "blade.persistent": "true", "blade.sandbox_type": "default"}
    return SimpleNamespace(
        name="blade-user-upgrade-test-default", short_id="old", status="exited", labels=labels,
        reload=Mock(), remove=Mock(), stop=Mock(),
        image=SimpleNamespace(attrs={"Config": {"Env": ["PATH=/old"]}}),
        attrs={
            "Config": {"Image": "test/sandbox:v0.0.30", "Env": ["PATH=/old", "CUSTOM=yes"], "Labels": labels},
            "HostConfig": {"NetworkMode": "bridge", "Binds": ["user-home:/root:rw"], "Memory": 1024},
            "Mounts": [{"Type": "volume", "Name": "user-home", "Destination": "/root", "RW": True}],
        },
    )


@pytest.mark.parametrize("failure", ["none", "create", "wake", "name_taken"])
def test_swap_preserves_mounts_and_yields_to_wake(failure):
    old = sleeping_container()
    client = Mock()
    client.api.create_container_from_config.return_value = {"Id": "candidate"}
    if failure == "create":
        client.api.create_container_from_config.side_effect = RuntimeError("no space")
    elif failure == "wake":
        old.remove.side_effect = docker.errors.APIError("running", response=SimpleNamespace(status_code=409))
    elif failure == "name_taken":
        client.api.rename.side_effect = docker.errors.APIError("name taken", response=SimpleNamespace(status_code=409))
    if failure in {"create", "wake"}:
        with pytest.raises((RuntimeError, docker.errors.APIError)):
            upgrade_sleeping_container(client, old, ("test/sandbox:v0.0.31", (0, 0, 31)))
    else:
        assert upgrade_sleeping_container(client, old, ("test/sandbox:v0.0.31", (0, 0, 31)))
    config = client.api.create_container_from_config.call_args.args[0]
    assert config["HostConfig"] == old.attrs["HostConfig"]
    assert config["Env"] == ["CUSTOM=yes"]
    assert config["Image"].endswith(":v0.0.31")
    client.volumes.delete.assert_not_called()
    client.api.start.assert_not_called()
    if failure == "create":
        old.remove.assert_not_called()
    else:
        old.remove.assert_called_once_with()
    if failure in {"wake", "name_taken"}:
        client.api.remove_container.assert_called_once_with("candidate")


@pytest.mark.parametrize("state,image", [
    ("running", "test/sandbox:v0.0.30"), ("paused", "test/sandbox:v0.0.30"),
    ("exited", "test/sandbox:v0.0.31"), ("exited", "test/sandbox:v0.0.32"),
    ("exited", "other/sandbox:v0.0.30"), ("exited", "test/sandbox:custom"),
])
def test_running_or_non_upgrade_target_is_untouched(state, image):
    old = sleeping_container()
    old.status = state
    old.attrs["Config"]["Image"] = image
    client = Mock()
    assert not upgrade_sleeping_container(client, old, ("test/sandbox:v0.0.31", (0, 0, 31)))
    old.remove.assert_not_called()
    client.api.create_container_from_config.assert_not_called()


def test_local_target_includes_configured_version():
    client = Mock()
    client.images.list.return_value = [SimpleNamespace(tags=["test/sandbox:v0.0.31"])]
    assert local_upgrade_target(client, "test/sandbox:v0.0.31") == ("test/sandbox:v0.0.31", (0, 0, 31))
    assert local_upgrade_target(client, "test/sandbox:v0.0.30") == ("test/sandbox:v0.0.31", (0, 0, 31))
    assert local_upgrade_target(client, "test/sandbox:custom") is None
    client.images.pull.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("already_asleep", [True, False])
async def test_reaper_upgrades_sleeping_and_newly_idle_containers_off_loop(already_asleep, tmp_path):
    old = sleeping_container()
    if not already_asleep:
        old.status = "running"
        old.stop.side_effect = lambda **_: setattr(old, "status", "exited")
    client = Mock()
    entered = threading.Event()
    release = threading.Event()

    def create(*args, **kwargs):
        entered.set()
        assert release.wait(3), "event loop could not release Docker worker"
        return {"Id": "candidate"}

    client.api.create_container_from_config.side_effect = create
    task = asyncio.create_task(_reap_containers(
        [old], timeout_sec=1, grace_period_sec=0, read_last_active_func=AsyncMock(return_value=0),
        on_reap=None, history_paths_for_user=lambda _user: [], upgrade_client=client, upgrade_target=("test/sandbox:v0.0.31", (0, 0, 31)),
        port_lock_root=tmp_path,
    ))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        # Cancellation must not release the lifecycle lock while the swap runs.
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    client.api.rename.assert_called_once_with("candidate", old.name)


@pytest.mark.docker
@pytest.mark.parametrize("home_kind", ["bind", "volume"])
def test_real_docker_sleep_upgrade_preserves_files(tmp_path, home_kind):
    client = docker.from_env()
    base = client.images.get("python:3.12-alpine")  # preloaded; never pull in a test
    run_id = uuid.uuid4().hex[:12]
    repo = f"blade-upgrade-test-{run_id}"
    user = f"upgrade-{run_id}"
    name = f"blade-user-{user}-default"
    base.tag(repo, "v0.0.30")
    base.tag(repo, "v0.0.31")
    volume = client.volumes.create(name=f"{repo}-home") if home_kind == "volume" else None
    home = volume.name if volume is not None else str(tmp_path)
    labels = {"blade.user_id": user, "blade.persistent": "true", "blade.sandbox_type": "default"}
    try:
        old = client.containers.run(
            f"{repo}:v0.0.30", "sleep infinity", name=name, detach=True,
            network_mode="bridge", labels=labels, volumes={home: {"bind": "/root", "mode": "rw"}},
        )
        assert old.exec_run(["sh", "-c", "echo kept > /root/kept; echo reset > /system-layer-test"]).exit_code == 0
        old.stop(timeout=1)
        assert upgrade_sleeping_container(client, old, (f"{repo}:v0.0.31", (0, 0, 31)))
        new = client.containers.get(name)
        assert new.status == "created"
        assert new.attrs["Config"]["Image"] == f"{repo}:v0.0.31"
        new.start()
        assert new.exec_run(["cat", "/root/kept"]).output.strip() == b"kept"
        assert new.exec_run(["test", "!", "-e", "/system-layer-test"]).exit_code == 0
        # A real concurrent wake must be rejected by Docker, not force removed.
        new.stop(timeout=1)
        real_remove = new.remove

        def wake_then_remove(**kwargs):
            new.start()
            return real_remove(**kwargs)

        new.remove = wake_then_remove
        # Change the target semver only; the local image exists and no pull occurs.
        base.tag(repo, "v0.0.32")
        with pytest.raises(docker.errors.APIError):
            upgrade_sleeping_container(client, new, (f"{repo}:v0.0.32", (0, 0, 32)))
        new.reload()
        assert new.status == "running"
    finally:
        for container in client.containers.list(all=True, filters={"label": f"blade.user_id={user}"}):
            container.remove(force=True)
        if volume is not None:
            volume.remove()
        for tag in ("v0.0.30", "v0.0.31", "v0.0.32"):
            try:
                client.images.remove(f"{repo}:{tag}")
            except docker.errors.ImageNotFound:
                pass
        client.close()
