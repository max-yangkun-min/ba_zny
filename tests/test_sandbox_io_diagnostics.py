"""Device and cgroup evidence must not silently point to a different mount."""

import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

spec = importlib.util.spec_from_file_location(
    "io_diagnostics", Path(__file__).parents[1] / "scripts/diagnose_sandbox_io.py"
)
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def descriptor(monkeypatch, *, path="/data/file", device="8:2", mount_id="3"):
    major, minor = map(int, device.split(":"))
    close = Mock()
    monkeypatch.setattr(
        module,
        "os",
        SimpleNamespace(
            O_PATH=0x200000,
            O_CLOEXEC=0x80000,
            open=Mock(return_value=77),
            close=close,
            fstat=lambda _: SimpleNamespace(st_dev=os.makedev(major, minor)),
            major=os.major,
            minor=os.minor,
            readlink=lambda _: path,
        ),
    )
    monkeypatch.setattr(Path, "read_text", lambda _: f"pos: 0\nmnt_id: {mount_id}\n")
    return close


def test_mount_mapping_decodes_spaces_and_uses_descriptor_identity(monkeypatch):
    records = module.mount_records(
        "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n"
        "2 1 8:2 / /data rw - ext4 /dev/sdb rw\n"
        "3 2 8:3 / /data/model\\040files rw - xfs /dev/sdc rw\n"
    )
    close = descriptor(monkeypatch, path="/data/model files/a", device="8:3")
    result = module.opened_path_mount("/data/model files/a", records)
    assert result["mount"]["mount"] == "/data/model files"
    close.assert_called_once_with(77)
    module.os.open.assert_called_once_with(
        "/data/model files/a", module.os.O_PATH | module.os.O_CLOEXEC
    )


@pytest.mark.parametrize(
    "reverse", [False, True], ids=["hidden-first", "visible-first"]
)
def test_stacked_mounts_match_descriptor_instead_of_record_order(monkeypatch, reverse):
    stacked = [
        "2 1 8:1 /hidden /data rw - ext4 /dev/sda1 rw",
        "3 2 8:2 /visible /data rw - xfs /dev/sdb rw",
    ]
    if reverse:
        stacked.reverse()
    records = module.mount_records(
        "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" + "\n".join(stacked)
    )
    descriptor(monkeypatch)
    active = module.opened_path_mount("/data/file", records)["mount"]
    assert active["mount_id"] == "3"
    assert active["root"] == "/visible"


def test_same_device_overmount_ignores_hidden_deeper_mount(monkeypatch):
    records = module.mount_records(
        "1 0 8:1 / / rw - ext4 /dev/root rw\n"
        "2 1 8:1 /old /data rw - ext4 /dev/root rw\n"
        "3 2 8:1 /hidden-child /data/sub rw - ext4 /dev/root rw\n"
        "4 2 8:1 /replacement /data rw - ext4 /dev/root rw\n"
    )
    descriptor(monkeypatch, path="/data/sub/file", device="8:1", mount_id="4")
    result = module.opened_path_mount("/data/sub/file", records)
    assert result["mount"]["mount_id"] == "4"
    assert result["mount"]["root"] == "/replacement"


@pytest.mark.parametrize(
    "mount_id,device",
    [("9", "8:2"), ("3", "8:1"), ("", "8:2")],
    ids=["missing-snapshot", "device-drift", "missing-id"],
)
def test_descriptor_snapshot_mismatch_stays_unverified(monkeypatch, mount_id, device):
    records = module.mount_records("3 1 8:2 / /data rw - ext4 /dev/root rw\n")
    close = descriptor(monkeypatch, device=device, mount_id=mount_id)
    result = module.path_evidence("/data/file", records)
    assert result["status"] == "unverified"
    assert "mount" not in result
    close.assert_called_once_with(77)


def test_unreadable_fdinfo_stays_unverified_and_closes_descriptor(monkeypatch):
    records = module.mount_records("3 1 8:2 / /data rw - ext4 /dev/root rw\n")
    close = descriptor(monkeypatch)

    def unreadable(_):
        raise PermissionError("fdinfo unreadable")

    monkeypatch.setattr(Path, "read_text", unreadable)
    assert module.path_evidence("/data/file", records)["status"] == "unverified"
    close.assert_called_once_with(77)


def test_cgroup_subtree_mount_does_not_claim_ancestor_visibility():
    records = module.mount_records(
        "1 0 0:27 /tenant /sys/fs/cgroup rw - cgroup2 cgroup rw\n"
    )
    assert module.cgroup_v2_path("0::/tenant/container", records) is None


def test_cgroup_traversal_is_rejected():
    records = module.mount_records("1 0 0:27 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n")
    with pytest.raises(ValueError, match="无效"):
        module.cgroup_v2_path("0::/../../etc", records)


@pytest.mark.parametrize(
    "membership",
    [
        "0::/unrelated-process",
        "5:blkio:/docker/expected-container\n0::/user.slice/docker.service",
        "0::/docker/expected-container\n0::/another-group",
    ],
    ids=["mismatched", "hybrid", "duplicate-unified"],
)
def test_daemon_pid_mismatch_rejects_local_device_mapping(monkeypatch, membership):
    monkeypatch.setattr(module.sys, "platform", "linux")
    monkeypatch.setattr(module.os, "readlink", lambda _: "namespace")
    monkeypatch.setattr(
        Path, "read_text", lambda _: "1 0 8:1 / / rw - ext4 /dev/sda rw\n"
    )
    monkeypatch.setattr(
        module, "read_evidence", lambda _: {"status": "read", "value": membership}
    )
    monkeypatch.setattr(
        module,
        "docker_json",
        lambda _socket, command, *_: (
            {"CgroupVersion": "2"}
            if command == "info"
            else [{"Id": "expected-container", "State": {"Pid": 123}}]
        ),
    )
    with pytest.raises(ValueError, match="不匹配"):
        module.collect("/var/run/docker.sock", ["sandbox"], ["/data"])


@pytest.mark.parametrize(
    "failure", [FileNotFoundError, PermissionError], ids=["removed", "unreadable"]
)
def test_cgroup_collection_does_not_claim_missing_or_unreadable_files(
    monkeypatch, failure
):
    records = module.mount_records("1 0 0:27 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n")

    monkeypatch.setattr(
        module, "opened_path_mount", lambda _source, records: {"mount": records[0]}
    )

    def failing_read(_):
        raise failure()

    monkeypatch.setattr(Path, "read_text", failing_read)
    result = module.cgroup_evidence("0::/docker/container", records)
    assert result["status"] == "incomplete"
    expected = "missing" if failure is FileNotFoundError else "unreadable"
    assert result["ancestors"][0]["cgroup.procs"]["status"] == expected


def test_cgroup_observed_requires_core_and_io_evidence(monkeypatch):
    records = module.mount_records("1 0 0:27 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n")
    monkeypatch.setattr(
        module, "opened_path_mount", lambda _source, records: {"mount": records[0]}
    )
    monkeypatch.setattr(Path, "read_text", lambda _: "")
    assert (
        module.cgroup_evidence("0::/docker/container", records)["status"] == "observed"
    )


def test_daemon_v1_is_rejected_before_inspecting_local_paths(monkeypatch):
    monkeypatch.setattr(module.sys, "platform", "linux")
    monkeypatch.setattr(module.os, "readlink", lambda _: "namespace")
    monkeypatch.setattr(module, "docker_json", lambda *_: {"CgroupVersion": "1"})
    with pytest.raises(ValueError, match="未使用 cgroup v2"):
        module.collect("/var/run/docker.sock", ["sandbox"], [])


def test_read_only_host_backed_mounts_are_collected(monkeypatch):
    monkeypatch.setattr(module.sys, "platform", "linux")
    monkeypatch.setattr(module.os, "readlink", lambda _: "namespace")
    monkeypatch.setattr(
        Path, "read_text", lambda _: "1 0 8:1 / / rw - ext4 /dev/root rw\n"
    )
    monkeypatch.setattr(
        module,
        "read_evidence",
        lambda _: {"status": "read", "value": "0::/docker/container-id"},
    )
    monkeypatch.setattr(module, "path_evidence", lambda source, _: {"source": source})
    monkeypatch.setattr(module, "cgroup_evidence", lambda *_: {})
    item = {
        "Id": "container-id",
        "State": {"Pid": 123},
        "Mounts": [
            {
                "Type": "bind",
                "Source": "/models",
                "Destination": "/models",
                "RW": False,
            },
            {
                "Type": "volume",
                "Source": "/volumes/dataset",
                "Destination": "/data",
                "RW": False,
            },
            {
                "Type": "bind",
                "Source": "/workspace",
                "Destination": "/workspace",
                "RW": True,
            },
            {"Type": "tmpfs", "Source": "tmpfs", "Destination": "/tmp", "RW": True},
        ],
    }
    monkeypatch.setattr(
        module,
        "docker_json",
        lambda _socket, command, *_: (
            {"CgroupVersion": "2"} if command == "info" else [item]
        ),
    )
    paths = module.collect("/var/run/docker.sock", ["sandbox"], [])["containers"][0][
        "paths"
    ]
    mounts = [path for path in paths if path["kind"] == "mount"]
    assert [(path["source"], path["read_write"]) for path in mounts] == [
        ("/models", False),
        ("/volumes/dataset", False),
        ("/workspace", True),
    ]


def sysfs_device(tmp_path, number, name, parent=None, *, virtual=False):
    root = tmp_path / "sys/dev/block"
    root.mkdir(parents=True, exist_ok=True)
    actual = (
        parent / name
        if parent is not None
        else tmp_path
        / (
            "sys/devices/virtual/block"
            if virtual
            else "sys/devices/pci0000:00/virtio0/block"
        )
        / name
    )
    actual.mkdir(parents=True)
    (actual / "dev").write_text(number)
    if parent is not None:
        (actual / "partition").write_text("1")
    else:
        (actual / "slaves").mkdir()
    (root / number).symlink_to(actual)
    return actual


def test_partition_parent_and_recursive_mapper_topology_are_deduplicated(tmp_path):
    disk = sysfs_device(tmp_path, "253:0", "vda")
    partition = sysfs_device(tmp_path, "253:1", "vda1", disk)
    lower = sysfs_device(tmp_path, "252:0", "dm-0", virtual=True)
    upper = sysfs_device(tmp_path, "252:1", "dm-1", virtual=True)
    (lower / "slaves/vda1").symlink_to(partition)
    (upper / "slaves/dm-0").symlink_to(lower)
    (upper / "slaves/vda").symlink_to(disk)
    result = module.block_topology("252:1", tmp_path / "sys/dev/block")
    assert result["status"] == "complete"
    nodes = {node["device"]: node for node in result["nodes"]}
    assert len(result["nodes"]) == len(nodes) == 4
    assert nodes["253:1"]["underlying"] == [
        {"relation": "partition_parent", "device": "253:0"}
    ]
    assert nodes["252:0"]["underlying"] == [{"relation": "slave", "device": "253:1"}]
    assert nodes["253:0"]["underlying"] == []


@pytest.mark.parametrize("failure", ["cycle", "missing", "permission"])
def test_unresolved_block_topology_is_incomplete(tmp_path, monkeypatch, failure):
    first = sysfs_device(tmp_path, "252:0", "dm-0", virtual=True)
    second = sysfs_device(tmp_path, "252:1", "dm-1", virtual=True)
    (first / "slaves/dm-1").symlink_to(second)
    if failure == "cycle":
        (second / "slaves/dm-0").symlink_to(first)
    elif failure == "missing":
        (tmp_path / "sys/dev/block/252:1").unlink()
    else:
        iterdir = Path.iterdir

        def unreadable(path):
            if path == second / "slaves":
                raise PermissionError("sysfs denied")
            return iterdir(path)

        monkeypatch.setattr(Path, "iterdir", unreadable)
    result = module.block_topology("252:0", tmp_path / "sys/dev/block")
    assert result["status"] == "incomplete"
    assert (
        result["errors"][0]["error"]
        == {
            "cycle": "cycle",
            "missing": "FileNotFoundError",
            "permission": "PermissionError",
        }[failure]
    )


def test_path_with_unresolved_topology_is_not_reported_mapped(monkeypatch):
    monkeypatch.setattr(module, "opened_path_mount", lambda *_: {"device": "253:1"})
    monkeypatch.setattr(module, "block_topology", lambda *_: {"status": "incomplete"})
    assert module.path_evidence("/data", [])["status"] == "topology_incomplete"


@pytest.mark.parametrize(
    "loop", [True, False], ids=["loop-file-backend", "unknown-virtual-leaf"]
)
def test_virtual_leaf_without_slaves_does_not_claim_resolved_backing(tmp_path, loop):
    device = sysfs_device(
        tmp_path, "7:0", "loop0" if loop else "unknown0", virtual=True
    )
    if loop:
        (device / "loop").mkdir()
        (device / "loop/backing_file").write_text("/data/container-image.raw")
    result = module.block_topology("7:0", tmp_path / "sys/dev/block")
    assert result["status"] == "incomplete"
    assert result["nodes"][0]["status"] == "incomplete"
    assert result["errors"] == [
        {
            "device": "7:0",
            "error": "loop_backing_unresolved"
            if loop
            else "virtual_backing_unresolved",
        }
    ]
