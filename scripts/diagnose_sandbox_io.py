#!/usr/bin/env python3
"""Read-only IO evidence collection; run on the Docker daemon host, not inside BA."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def read_evidence(path: Path) -> dict[str, str]:
    try:
        return {"status": "read", "value": path.read_text().strip()}
    except FileNotFoundError:
        return {"status": "missing"}
    except OSError as exc:
        return {"status": "unreadable", "error": type(exc).__name__}


def unescape_mount(value: str) -> str:
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)


def mount_records(text: str) -> list[dict[str, str]]:
    records = []
    for line in text.splitlines():
        before, separator, after = line.partition(" - ")
        fields, extra = before.split(), after.split()
        if not separator or len(fields) < 6 or len(extra) < 3:
            raise ValueError("无法解析宿主 mountinfo")
        records.append(
            {
                "mount_id": fields[0],
                "parent_id": fields[1],
                "device": fields[2],
                "root": unescape_mount(fields[3]),
                "mount": unescape_mount(fields[4]),
                "filesystem": extra[0],
                "source": unescape_mount(extra[1]),
            }
        )
    return records


def opened_path_mount(source: str, records: list[dict[str, str]]) -> dict:
    if not hasattr(os, "O_PATH"):
        raise ValueError("路径归属核对需要 Linux O_PATH 与 fdinfo mnt_id")
    descriptor = os.open(source, os.O_PATH | os.O_CLOEXEC)
    try:
        stat = os.fstat(descriptor)
        device = f"{os.major(stat.st_dev)}:{os.minor(stat.st_dev)}"
        path = Path(os.readlink(f"/proc/self/fd/{descriptor}"))
        if not path.is_absolute() or str(path).endswith(" (deleted)"):
            raise ValueError("打开路径已删除或无法解析为宿主绝对路径")
        info = Path(f"/proc/self/fdinfo/{descriptor}").read_text()
        ids = re.findall(r"^mnt_id:\s*(\d+)\s*$", info, re.MULTILINE)
        if len(ids) != 1:
            raise ValueError("fdinfo 没有唯一的 mnt_id")
        matches = [record for record in records if record["mount_id"] == ids[0]]
        if len(matches) != 1:
            raise ValueError(f"mountinfo 快照不包含唯一的 mount ID {ids[0]}")
        mount = matches[0]
        if mount["device"] != device or not path.is_relative_to(mount["mount"]):
            raise ValueError("打开路径与 mountinfo 快照不一致")
        return {"path": str(path), "device": device, "mount": mount}
    finally:
        os.close(descriptor)


def path_evidence(source: str, records: list[dict[str, str]]) -> dict:
    result: dict = {"source": source, "status": "unverified"}
    try:
        result.update(opened_path_mount(source, records))
        device = result["device"]
        topology = block_topology(device)
        result["block_topology"] = topology
        result["status"] = (
            "mapped" if topology["status"] == "complete" else "topology_incomplete"
        )
    except (OSError, ValueError) as exc:
        result["error"] = str(exc)
    return result


def block_topology(device: str, sys_dev_block: Path = Path("/sys/dev/block")) -> dict:
    """Keep each device once; partition parents and DM slaves are edges, not additive IO."""
    nodes: dict[str, dict] = {}
    active: set[str] = set()
    errors = []

    def read_device(path: Path) -> str:
        value = path.read_text().strip()
        if not re.fullmatch(r"\d+:\d+", value):
            raise ValueError(f"无效的设备编号: {path}")
        return value

    def visit(number: str) -> None:
        if number in active:
            errors.append({"device": number, "error": "cycle"})
            return
        if number in nodes:
            return
        if len(nodes) >= 256:
            errors.append({"device": number, "error": "topology_limit"})
            return
        node = nodes[number] = {
            "device": number,
            "status": "incomplete",
            "underlying": [],
        }
        active.add(number)
        try:
            resolved = (sys_dev_block / number).resolve(strict=True)
            node["name"] = resolved.name
            if read_device(resolved / "dev") != number:
                raise ValueError("sysfs 链接与设备编号不一致")
            try:
                partition = (resolved / "partition").read_text().strip()
            except FileNotFoundError:
                partition = None
            if partition is not None:
                if not partition.isdigit() or int(partition) <= 0:
                    raise ValueError("无效的 sysfs partition 编号")
                node["underlying"].append(
                    {
                        "relation": "partition_parent",
                        "device": read_device(resolved.parent / "dev"),
                    }
                )
            else:
                # iterdir must surface ENOENT/EACCES; glob can hide unreadable/missing topology.
                for slave in sorted((resolved / "slaves").iterdir()):
                    node["underlying"].append(
                        {"relation": "slave", "device": read_device(slave / "dev")}
                    )
                if not node["underlying"]:
                    try:
                        backing_file = (resolved / "loop/backing_file").read_text()
                    except FileNotFoundError:
                        backing_file = None
                    virtual_root = sys_dev_block.parent.parent / "devices/virtual/block"
                    reason = (
                        "loop_backing_unresolved"
                        if backing_file is not None
                        else "virtual_backing_unresolved"
                        if resolved.is_relative_to(virtual_root.resolve())
                        else None
                    )
                    if reason:
                        node["error"] = reason
                        errors.append({"device": number, "error": reason})
                        return
            node["status"] = "observed"
            for edge in node["underlying"]:
                visit(edge["device"])
        except (OSError, ValueError, RuntimeError) as exc:
            node["error"] = type(exc).__name__
            errors.append({"device": number, "error": type(exc).__name__})
        finally:
            active.remove(number)

    visit(device)
    return {
        "status": "incomplete" if errors else "complete",
        "root": device,
        "nodes": list(nodes.values()),
        "errors": errors,
    }


def unified_membership(membership: str) -> str | None:
    groups = [line[3:] for line in membership.splitlines() if line.startswith("0::")]
    return groups[0] if len(groups) == 1 else None


def cgroup_v2_path(membership: str, records: list[dict[str, str]]) -> Path | None:
    unified = unified_membership(membership)
    if unified is None:
        return None
    group = Path(unified)
    if not group.is_absolute() or ".." in group.parts:
        raise ValueError("无效的 cgroup 路径")
    for record in records:
        if record["filesystem"] == "cgroup2" and group.is_relative_to(record["root"]):
            # A subtree mount hides ancestors: do not claim the full host budget was read.
            if record["root"] != "/":
                continue
            return Path(record["mount"]) / group.relative_to("/")
    return None


def cgroup_evidence(membership: str, records: list[dict[str, str]]) -> dict:
    group = cgroup_v2_path(membership, records)
    if group is None:
        return {
            "status": "unverified",
            "reason": "需要宿主完整 cgroup v2 层级；v1/子树挂载未支持",
        }
    try:
        mount = opened_path_mount(str(group), records)["mount"]
        if mount["filesystem"] != "cgroup2" or mount["root"] != "/":
            raise ValueError("打开的路径不是完整宿主 cgroup v2 挂载")
    except (OSError, ValueError) as exc:
        return {"status": "unverified", "reason": str(exc)}
    root = Path(mount["mount"])
    ancestors = []
    complete = True
    current = group
    while current.is_relative_to(root):
        files = {
            name: read_evidence(current / name)
            for name in (
                "cgroup.procs",
                "cgroup.controllers",
                "cgroup.subtree_control",
                "io.max",
                "io.stat",
            )
        }
        # The root has no io.max; any other missing/unreadable file means incomplete evidence.
        required = [name for name in files if name != "io.max" or current != root]
        complete = complete and all(
            files[name]["status"] == "read" for name in required
        )
        ancestors.append(
            {
                "path": str(current),
                **files,
            }
        )
        if current == root:
            break
        current = current.parent
    return {"status": "observed" if complete else "incomplete", "ancestors": ancestors}


def docker_json(socket: str, *args: str):
    command = ["docker", "--host", f"unix://{socket}", *args]
    result = subprocess.run(
        command, capture_output=True, text=True, timeout=30, check=True
    )
    return json.loads(result.stdout)


def collect(socket: str, containers: list[str], platform_paths: list[str]) -> dict:
    if sys.platform != "linux" or not Path(socket).is_absolute():
        raise ValueError(
            "请在 Linux Docker daemon 宿主运行，并指定绝对 Unix socket 路径"
        )
    for namespace in ("mnt", "cgroup"):
        if os.readlink(f"/proc/self/ns/{namespace}") != os.readlink(
            f"/proc/1/ns/{namespace}"
        ):
            raise ValueError(
                "当前进程不在 PID 1 的 mount/cgroup namespace，请直接在宿主运行"
            )
    info = docker_json(socket, "info", "--format", "{{json .}}")
    if str(info.get("CgroupVersion")) != "2":
        raise ValueError("当前 Docker daemon 未使用 cgroup v2，无法验证 IO 归属")
    records = mount_records(Path("/proc/self/mountinfo").read_text())
    inspected = docker_json(socket, "inspect", "--type", "container", *containers)
    memberships = []
    for item in inspected:
        pid = item.get("State", {}).get("Pid", 0)
        membership = (
            read_evidence(Path(f"/proc/{pid}/cgroup")).get("value", "") if pid else ""
        )
        unified = unified_membership(membership)
        # A mounted Docker socket alone does not prove these /proc and /sys belong to it.
        if not unified or item["Id"] not in unified:
            raise ValueError(
                "容器 PID/cgroup 与本机不匹配；请在 daemon 宿主选择正在运行的容器采集"
            )
        memberships.append(membership)
    report = {
        "status": "evidence_only_not_isolation_verified",
        "daemon": {
            key: info.get(key)
            for key in (
                "ID",
                "Name",
                "ServerVersion",
                "Driver",
                "DockerRootDir",
                "CgroupDriver",
                "CgroupVersion",
                "SecurityOptions",
            )
        },
        "platform_paths": [path_evidence(p, records) for p in platform_paths],
        "containers": [],
        "not_measured": [
            "持续 BPS/IOPS",
            "buffered IO 写回归属",
            "平台 SLO",
            "用户公平性",
        ],
    }
    for item, membership in zip(inspected, memberships, strict=True):
        paths = [
            {
                "kind": "mount",
                "destination": m["Destination"],
                "mount_type": m["Type"],
                "read_write": m.get("RW"),
                **path_evidence(m["Source"], records),
            }
            for m in item.get("Mounts", [])
            if m.get("Type") in {"bind", "volume"} and m.get("Source")
        ]
        upper = (item.get("GraphDriver", {}).get("Data") or {}).get("UpperDir")
        paths.append(
            {
                "kind": "writable_layer",
                **(
                    path_evidence(upper, records)
                    if upper
                    else {"status": "unverified", "reason": "daemon 未提供 UpperDir"}
                ),
            }
        )
        host_config = item.get("HostConfig") or {}
        report["containers"].append(
            {
                "id": item["Id"],
                "name": item.get("Name"),
                "paths": paths,
                "cgroup": cgroup_evidence(membership, records),
                "configured_io": {
                    key: value
                    for key, value in host_config.items()
                    if key.startswith("Blkio") or key == "CgroupParent"
                },
            }
        )
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("containers", nargs="+", help="正在运行的沙盒容器名称或 ID")
    parser.add_argument("--docker-socket", default="/var/run/docker.sock")
    parser.add_argument(
        "--platform-path", action="append", default=[], help="平台宿主数据路径，可重复"
    )
    args = parser.parse_args()
    try:
        report = collect(args.docker_socket, args.containers, args.platform_path)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        # Do not print Docker inspect or stderr: either can contain unrelated private data.
        print(
            json.dumps(
                {"status": "collection_failed", "error": str(exc)}, ensure_ascii=False
            )
        )
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
