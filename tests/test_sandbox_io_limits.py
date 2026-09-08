from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests
from docker.errors import APIError

from blade_agent.host.sandbox.docker import SandboxConfig
from blade_agent.host.sandbox.io_limits import (
    DockerIOLimitsMixin,
    IO_FIELDS,
    SandboxIOLimits,
)


def policy(path="/dev/disk/by-id/test"):
    return SandboxIOLimits(
        daemon_id="daemon-a",
        devices=[
            dict(
                path=path,
                read_bps=1000,
                write_bps=2000,
                read_iops=100,
                write_iops=200,
            )
        ],
    )


class Provider(DockerIOLimitsMixin):
    def __init__(self, limits):
        self._config = SandboxConfig(io_limits=limits)
        self.info = {
            "ID": "daemon-a",
            "CgroupVersion": "2",
            "ServerVersion": "29.6.0",
            "BlkioReadBpsDevice": True,
            "BlkioWriteBpsDevice": True,
            "BlkioReadIOpsDevice": True,
            "BlkioWriteIOpsDevice": True,
        }
        self.updates = []

    def _get_client(self):
        return SimpleNamespace(info=lambda: self.info)

    async def _read_docker_info(self, _client):
        return self.info

    def _post_host_resources(self, container, payload):
        self.updates.append(payload)
        container.attrs["HostConfig"].update(payload)


def container():
    return SimpleNamespace(
        id="sandbox",
        attrs={"HostConfig": {"Memory": 123}},
        reload=lambda: None,
        client=SimpleNamespace(api=SimpleNamespace(_version="1.55")),
    )


@pytest.mark.asyncio
async def test_apply_reuse_change_and_clear_device_rules():
    provider = Provider(policy())
    box = container()
    await provider._ensure_io_limits(box)
    await provider._ensure_io_limits(box)
    assert len(provider.updates) == 1
    assert provider._io_limit_status[box.id] == "configured_unverified"
    provider._config.io_limits = policy("/dev/new-device")
    await provider._ensure_io_limits(box)
    assert provider.updates[-1]["BlkioDeviceWriteBps"] == [
        {"Path": "/dev/disk/by-id/test", "Rate": 0},
        {"Path": "/dev/new-device", "Rate": 2000},
    ]
    provider._config.io_limits = SandboxIOLimits(daemon_id="daemon-a", devices=[])
    await provider._ensure_io_limits(box)
    assert provider._io_limit_status[box.id] == "unisolated:explicitly_cleared"
    assert box.attrs["HostConfig"]["Memory"] == 123


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "info_patch,status",
    [
        ({"ID": "other"}, "daemon_mismatch"),
        ({"CgroupVersion": "1"}, "unsupported_cgroup"),
        ({"BlkioWriteBpsDevice": False}, "unsupported_io_controller"),
    ],
)
async def test_unverified_daemon_or_capability_does_not_write(info_patch, status):
    provider = Provider(policy())
    provider.info.update(info_patch)
    box = container()
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == f"unisolated:{status}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capability",
    [
        "BlkioReadBpsDevice",
        "BlkioWriteBpsDevice",
        "BlkioReadIOpsDevice",
        "BlkioWriteIOpsDevice",
    ],
)
async def test_real_info_false_blocks_create_and_existing_inspect_match(capability):
    provider = Provider(policy())
    options = provider._fresh_io_create_options(provider._get_client())
    box = container()
    box.attrs["HostConfig"].update(
        {key: options[f"device_{field}"] for field, key in IO_FIELDS.items()}
    )
    provider.info[capability] = False
    assert provider._fresh_io_create_options(provider._get_client()) == {}
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == "unisolated:unsupported_io_controller"


@pytest.mark.asyncio
async def test_absent_info_capabilities_remain_unknown_and_can_be_attempted():
    provider = Provider(policy())
    provider.info = {"ID": "daemon-a", "CgroupVersion": "2", "ServerVersion": "29.6.0"}
    assert provider._fresh_io_create_options(provider._get_client())["device_write_bps"]
    box = container()
    await provider._ensure_io_limits(box)
    assert provider.updates
    assert provider._io_limit_status[box.id] == "configured_unverified"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "clear_supported", [True, False], ids=["unrelated-false", "requested-false"]
)
async def test_clear_checks_only_directions_with_existing_rules(clear_supported):
    provider = Provider(SandboxIOLimits(daemon_id="daemon-a", devices=[]))
    provider.info.update(
        {"BlkioReadBpsDevice": False, "BlkioWriteBpsDevice": clear_supported}
    )
    box = container()
    box.attrs["HostConfig"]["BlkioDeviceWriteBps"] = [{"Path": "/dev/old", "Rate": 99}]
    await provider._ensure_io_limits(box)
    if clear_supported:
        assert provider.updates[-1] == {
            "BlkioDeviceReadBps": [],
            "BlkioDeviceWriteBps": [{"Path": "/dev/old", "Rate": 0}],
            "BlkioDeviceReadIOps": [],
            "BlkioDeviceWriteIOps": [],
        }
        assert provider._io_limit_status[box.id] == "unisolated:explicitly_cleared"
    else:
        assert provider.updates == []
        assert (
            provider._io_limit_status[box.id] == "unisolated:unsupported_io_controller"
        )


@pytest.mark.asyncio
async def test_missing_policy_preserves_existing_rules_and_dynamic_resolver_applies_new_policy():
    provider = Provider(None)
    box = container()
    box.attrs["HostConfig"]["BlkioDeviceWriteBps"] = [{"Path": "/dev/old", "Rate": 99}]
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == "unisolated:not_configured"
    provider._config.io_limits_provider = policy
    await provider._ensure_io_limits(box)
    assert provider.updates


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reject", [True, False], ids=["api-rejected", "ignored-update"]
)
async def test_failed_update_stays_usable_and_never_claims_configured(reject):
    provider = Provider(policy())

    def update(_container, _payload):
        if reject:
            raise RuntimeError("controller rejected update")

    provider._post_host_resources = update
    box = container()
    await provider._ensure_io_limits(box)
    assert provider._io_limit_status[box.id] == (
        "unisolated:apply_failed" if reject else "unisolated:readback_mismatch"
    )


@pytest.mark.asyncio
async def test_older_engine_can_create_with_limits_but_cannot_update_existing_container():
    provider = Provider(policy())
    provider.info = {"ID": "daemon-a", "CgroupVersion": "2", "ServerVersion": "29.1.3"}
    options = provider._fresh_io_create_options(provider._get_client())
    assert options["device_write_bps"] == [
        {"Path": "/dev/disk/by-id/test", "Rate": 2000}
    ]
    box = container()
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == "unisolated:unsupported_update"
    # Readback of a container created with those values is distinct from attempting an update.
    box.attrs["HostConfig"].update(
        {key: options[f"device_{field}"] for field, key in IO_FIELDS.items()}
    )
    await provider._ensure_io_limits(box)
    assert provider._io_limit_status[box.id] == "configured_unverified"


@pytest.mark.parametrize(
    "start_failed", [False, True], ids=["create-rejected", "start-rejected"]
)
def test_io_create_rejection_retries_without_limits_and_only_removes_own_unstarted_container(
    start_failed,
):
    provider = Provider(policy())
    box = container()
    fresh = SimpleNamespace(name="new-sandbox", status="created", remove=Mock())
    response = requests.Response()
    response.status_code = 400
    response.url = (
        f"http://docker/v1.45/containers/{'a' * 64}/start"
        if start_failed
        else "http://docker/v1.45/containers/create"
    )
    error = APIError("error", response=response, explanation="blkio device rejected")
    run = Mock(side_effect=[error, box])
    client = SimpleNamespace(
        containers=SimpleNamespace(run=run, get=Mock(return_value=fresh))
    )
    kwargs = {
        "name": fresh.name,
        **provider._fresh_io_create_options(provider._get_client()),
        "mem_limit": "8g",
    }
    assert provider._run_container_with_io_fallback(client, kwargs) is box
    assert run.call_count == 2
    assert "device_write_bps" not in run.call_args.kwargs
    assert run.call_args.kwargs["mem_limit"] == "8g"
    assert fresh.remove.call_count == int(start_failed)


def test_io_fallback_never_removes_a_running_container():
    provider = Provider(policy())
    fresh = SimpleNamespace(name="new-sandbox", status="running", remove=Mock())
    response = requests.Response()
    response.status_code = 400
    response.url = f"http://docker/containers/{'a' * 64}/start"
    error = APIError("error", response=response, explanation="blkio device rejected")
    client = SimpleNamespace(
        containers=SimpleNamespace(
            run=Mock(side_effect=error), get=Mock(return_value=fresh)
        )
    )
    with pytest.raises(APIError):
        provider._run_container_with_io_fallback(
            client,
            {
                "name": fresh.name,
                **provider._fresh_io_create_options(provider._get_client()),
            },
        )
    fresh.remove.assert_not_called()


@pytest.mark.asyncio
async def test_older_negotiated_api_does_not_attempt_device_update():
    provider = Provider(policy())
    box = container()
    box.client.api._version = "1.45"
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == "unisolated:unsupported_update"


@pytest.mark.asyncio
async def test_socket_replacement_ignores_cached_daemon_identity():
    provider = Provider(policy())
    stale = dict(provider.info)

    async def cached_info(_client):
        return stale

    provider._read_docker_info = cached_info
    provider.info = {**stale, "ID": "replacement-daemon"}
    assert provider._fresh_io_create_options(provider._get_client()) == {}
    box = container()
    await provider._ensure_io_limits(box)
    assert provider.updates == []
    assert provider._io_limit_status[box.id] == "unisolated:daemon_mismatch"
