from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox._blade_cli_push import push_blade_cli_if_needed
from blade_agent.host.sandbox._runtime_assets import binary_for_architecture


def elf(machine):
    header = bytearray(64)
    header[:6] = b"\x7fELF\x02\x01"
    header[18:20] = machine.to_bytes(2, "little")
    return bytes(header)


def test_select_remote_architecture_and_reject_missing_asset(tmp_path):
    native = tmp_path / "blade-browserd"
    native.write_bytes(elf(62))
    with pytest.raises(RuntimeError, match="Missing linux-arm64"):
        binary_for_architecture(native, "arm64")
    arm = tmp_path / "linux-arm64" / native.name
    arm.parent.mkdir()
    arm.write_bytes(elf(183))
    assert binary_for_architecture(native, "arm64") == arm
    assert binary_for_architecture(native, "amd64") == native
    with pytest.raises(RuntimeError, match="Unsupported"):
        binary_for_architecture(native, "../../outside")


@pytest.mark.asyncio
async def test_cli_publish_sends_destination_binary(tmp_path):
    native = tmp_path / "blade"
    native.write_bytes(elf(62))
    arm = tmp_path / "linux-arm64" / "blade"
    arm.parent.mkdir()
    arm.write_bytes(elf(183))
    uploaded = []

    class Client:
        async def reconcile_blade_cli(self, fingerprint):
            return SimpleNamespace(runtime_architecture="arm64", needs_push=True)

        async def push_blade_cli(self, data, fingerprint):
            uploaded.append(data)

    assert await push_blade_cli_if_needed(Client(), native, tmp_path / "lock") == "arm64"
    assert uploaded == [arm.read_bytes()]


def test_unknown_destination_never_selects_agent_native_binary(tmp_path):
    native = tmp_path / "blade"
    native.write_bytes(elf(62))
    with pytest.raises(RuntimeError, match="architecture is unavailable"):
        binary_for_architecture(native, "")


@pytest.mark.asyncio
@pytest.mark.parametrize("known", [None, "arm64"])
async def test_reconcile_failure_never_erases_destination_architecture(tmp_path, known):
    native = tmp_path / "blade"
    native.write_bytes(elf(62))

    class Client:
        async def reconcile_blade_cli(self, fingerprint):
            raise OSError("node temporarily unavailable")

        async def push_blade_cli(self, data, fingerprint):
            pytest.fail("must not publish a native binary without destination metadata")

    if known is None:
        with pytest.raises(RuntimeError, match="architecture is unavailable"):
            await push_blade_cli_if_needed(Client(), native)
    else:
        assert await push_blade_cli_if_needed(Client(), native, known_architecture=known) == "arm64"


@pytest.mark.asyncio
async def test_publish_failure_keeps_resolved_arm_architecture(tmp_path):
    native = tmp_path / "blade"
    native.write_bytes(elf(62))
    arm = tmp_path / "linux-arm64" / "blade"
    arm.parent.mkdir()
    arm.write_bytes(elf(183))

    class Client:
        async def reconcile_blade_cli(self, fingerprint):
            return SimpleNamespace(runtime_architecture="arm64", needs_push=True)

        async def push_blade_cli(self, data, fingerprint):
            assert data == arm.read_bytes()
            raise OSError("transient publishing failure")

    assert await push_blade_cli_if_needed(Client(), native) == "arm64"
