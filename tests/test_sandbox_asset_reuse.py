"""Asset reuse through the current BSS publisher and its shared digest/parser helpers."""

from __future__ import annotations

import hashlib
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox import _docker_assets
from blade_agent.host.sandbox._docker_assets import (
    FileState,
    SandboxAsset,
    host_asset_digest,
    _parse_probe,
)
from blade_agent.host.sandbox._grpc_assets import put_assets_if_changed


def test_host_digest_is_cached_but_follows_the_file(tmp_path: Path) -> None:
    """按 (size, mtime) 缓存：内容变了必须重新算，否则判据会一直用旧值。"""
    import os

    source = tmp_path / "bin"
    source.write_bytes(b"one")
    first = host_asset_digest(source)
    assert host_asset_digest(source) == first

    source.write_bytes(b"two-different-length")
    os.utime(source, (0, 0))
    assert host_asset_digest(source) != first


def test_host_digest_matches_a_plain_sha256(tmp_path: Path) -> None:
    """分块读出来的摘要必须和一次性读一模一样。"""
    source = tmp_path / "bin"
    payload = b"x" * (3 * (1 << 20) + 7)  # 跨多个 chunk 且不整除
    source.write_bytes(payload)
    assert host_asset_digest(source) == hashlib.sha256(payload).hexdigest()


def test_concurrent_misses_hash_once(tmp_path: Path, monkeypatch) -> None:
    """并发未命中只算一遍。

    冷缓存 + 高并发正是这次改动针对的场景；不做单飞的话，Docker 池里每个线程都
    会各读各算一份 12.7MB 的 blade。
    """
    source = tmp_path / "bin"
    source.write_bytes(b"payload")

    calls: list[int] = []
    real = _docker_assets._stream_digest
    started = threading.Barrier(8)

    def counting(path: Path) -> str:
        calls.append(1)
        return real(path)

    monkeypatch.setattr(_docker_assets, "_stream_digest", counting)
    monkeypatch.setattr(_docker_assets, "_digest_cache", {})
    monkeypatch.setattr(_docker_assets, "_digest_inflight", {})

    results: list[str] = []

    def worker() -> None:
        started.wait(timeout=5)
        results.append(_docker_assets.host_asset_digest(source))

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert len(results) == 8
    assert len(set(results)) == 1
    assert len(calls) == 1, f"同一个文件被算了 {len(calls)} 次"


class _Provider:
    def __init__(self, states=(), *, probe_error=False, chmod_exit=0):
        self.states = dict(states)
        self.probe_error = probe_error
        self.chmod_exit = chmod_exit
        self.commands = []
        self.writes = []
        self._client = SimpleNamespace(file_write=self.write)

    async def write(self, container_id, path, data):
        self.writes.append((container_id, path, data))

    async def _exec_on(self, container_id, command, **_kwargs):
        assert container_id == "cid"
        self.commands.append(command)
        if command.startswith("chmod "):
            return SimpleNamespace(exit_code=self.chmod_exit, output="")
        if self.probe_error:
            raise OSError("probe unavailable")
        output = "".join(
            f"{state.mode:o} {state.digest} {path}\n"
            for path, state in self.states.items()
        )
        return SimpleNamespace(exit_code=0, output=output)


def _asset(tmp_path, name, payload):
    path = tmp_path / name
    path.write_bytes(payload)
    return SandboxAsset(name, path, 0o755)


def test_shared_probe_parser_ignores_noise():
    path = "/usr/local/bin/thing"
    digest = "d" * 64
    output = (
        f"755 {digest} {path}\n\n"
        "stat: cannot stat '/usr/local/bin/missing'\n"
        "not-a-mode deadbeef /usr/local/bin/other\n"
    ).encode()
    assert _parse_probe(output) == {path: FileState(digest=digest, mode=0o755)}


@pytest.mark.asyncio
async def test_bss_bundle_writes_only_new_and_changed_assets(tmp_path):
    unchanged = _asset(tmp_path, "same", b"unchanged")
    changed = _asset(tmp_path, "changed", b"new version")
    missing = _asset(tmp_path, "missing", b"new tool")
    old_digest = hashlib.sha256(b"old version").hexdigest()
    provider = _Provider(
        {
            "/usr/local/bin/same": FileState(
                host_asset_digest(unchanged.source), 0o755
            ),
            "/usr/local/bin/changed": FileState(old_digest, 0o755),
        }.items()
    )
    uploaded, expected, present = await put_assets_if_changed(
        provider,
        "cid",
        assets=(unchanged, changed, missing),
        dest="/usr/local/bin",
        label="tools",
    )
    assert uploaded is True
    assert provider.writes == [
        ("cid", "/usr/local/bin/changed", b"new version"),
        ("cid", "/usr/local/bin/missing", b"new tool"),
    ]
    assert (
        expected["/usr/local/bin/changed"].digest
        == hashlib.sha256(b"new version").hexdigest()
    )
    assert present["/usr/local/bin/changed"].digest == old_digest
    assert "chmod 755 /usr/local/bin/same" not in provider.commands

    provider.states = expected
    provider.writes.clear()
    provider.commands.clear()
    uploaded, _, _ = await put_assets_if_changed(
        provider,
        "cid",
        assets=(unchanged, changed, missing),
        dest="/usr/local/bin",
        label="tools",
    )
    assert uploaded is False and provider.writes == []
    assert len(provider.commands) == 1


@pytest.mark.asyncio
async def test_bss_readonly_matching_binaries_survive_mode_repair_failure(
    tmp_path, caplog
):
    executable = _asset(tmp_path, "executable", b"mounted executable")
    repair = _asset(tmp_path, "repair", b"mounted executable to repair")
    provider = _Provider(
        {
            "/usr/local/bin/executable": FileState(
                host_asset_digest(executable.source), 0o775
            ),
            "/usr/local/bin/repair": FileState(host_asset_digest(repair.source), 0o644),
        }.items(),
        chmod_exit=1,
    )
    uploaded, _, _ = await put_assets_if_changed(
        provider,
        "cid",
        assets=(executable, repair),
        dest="/usr/local/bin",
        label="tools",
    )
    assert uploaded is False and provider.writes == []
    assert "chmod 755 /usr/local/bin/repair" in provider.commands
    assert "chmod 755 /usr/local/bin/executable" not in provider.commands
    assert "chmod 失败" in caplog.text


@pytest.mark.asyncio
async def test_bss_unreadable_probe_installs_the_required_asset(tmp_path):
    asset = _asset(tmp_path, "tool", b"required binary")
    provider = _Provider(probe_error=True)
    uploaded, _, present = await put_assets_if_changed(
        provider,
        "cid",
        assets=(asset,),
        dest="/usr/local/bin",
        label="tool",
    )
    assert uploaded is True and present == {}
    assert provider.writes == [("cid", "/usr/local/bin/tool", b"required binary")]
