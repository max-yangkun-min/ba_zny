
import pytest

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




def test_unknown_destination_never_selects_agent_native_binary(tmp_path):
    native = tmp_path / "blade"
    native.write_bytes(elf(62))
    with pytest.raises(RuntimeError, match="architecture is unavailable"):
        binary_for_architecture(native, "")
