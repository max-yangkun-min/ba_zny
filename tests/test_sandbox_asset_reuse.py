"""容器里已经有的二进制不再重传，但判据只认容器当前的真实状态。

每个新会话要往沙盒里推 31.8MB（blade 12.7 + browserd 6.8 + appmirrord 6.1 +
computer 6.1 + chrome 0.13），而持久容器按 (user, type) 复用、provider 却按会话
新建，所以绝大多数时候这些文件早就在里面了。

判据是容器内现读的 `<mode> <digest> <path>`，**不是**沙盒里的标记文件：沙盒里
agent 是 root，能覆盖二进制就能写一份对得上的标记，宿主从此再也不会把正确的
推回去；而持久容器是同一用户所有会话共用的，那就成了跨会话的驻留点。

mode 一起比是因为它一起坏：`chmod -x` 不改字节，只看摘要就会永远跳过，平台 CLI
静默不可用且没有任何东西指向原因。

四个方向都要盯：
- 一致就跳过（性能）
- 字节不一致必须传（**最要紧**：跳错了镜像升级的修复永远到不了容器，且不报错）
- 权限不一致必须传
- 读不到一律当作不一致（全新容器、exec 不可用）
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import re
import tarfile
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox import _docker_assets
from blade_agent.host.sandbox._docker_assets import (
    FileState,
    SandboxAsset,
    build_asset_archive,
    container_file_states,
    host_asset_digest,
    put_assets_if_changed,
)

DEST = "/usr/local/bin"


async def _inline_to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
    return fn(*args, **kwargs)


class _Container:
    """按 ``{绝对路径: (内容, mode)}`` 假装容器，照着探测命令回答。"""

    def __init__(self, files: dict[str, tuple[bytes, int]] | None = None) -> None:
        self.files = dict(files or {})
        self.put_archive_calls: list[tuple[str, bytes]] = []
        self.commands: list[str] = []

    def exec_run(self, cmd: list[str], **_kwargs: Any) -> SimpleNamespace:
        command = cmd[-1]
        self.commands.append(command)
        lines = []
        for path in re.findall(r"'([^']*)'", command):
            entry = self.files.get(path)
            if entry is None:
                continue
            data, mode = entry
            lines.append(f"{mode:o} {hashlib.sha256(data).hexdigest()} {path}")
        output = ("\n".join(lines) + "\n").encode() if lines else b""
        return SimpleNamespace(exit_code=0, output=output)

    def put_archive(self, path: str, data: bytes) -> bool:
        self.put_archive_calls.append((path, data))
        with tarfile.open(fileobj=io.BytesIO(data)) as tar:
            for member in tar.getmembers():
                extracted = tar.extractfile(member)
                if extracted is not None:
                    self.files[f"{path.rstrip('/')}/{member.name}"] = (
                        extracted.read(),
                        member.mode,
                    )
        return True


def _asset(tmp_path: Path, content: bytes = b"binary-v1") -> SandboxAsset:
    source = tmp_path / "blade-thing"
    source.write_bytes(content)
    return SandboxAsset("blade-thing", source, 0o755)


async def _put(container: _Container, asset: SandboxAsset) -> bool:
    outcome = await put_assets_if_changed(
        container,
        _inline_to_thread,
        assets=(asset,),
        dest=DEST,
        read_operation="read_thing",
        put_operation="install_thing",
        label="thing",
    )
    return outcome.uploaded


# --- 宿主侧摘要 ------------------------------------------------------------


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


# --- 跳过与不跳过 ----------------------------------------------------------


@pytest.mark.asyncio
async def test_identical_state_skips_the_upload(tmp_path: Path) -> None:
    asset = _asset(tmp_path)
    container = _Container({f"{DEST}/blade-thing": (asset.source.read_bytes(), 0o755)})

    assert await _put(container, asset) is False
    assert container.put_archive_calls == []


@pytest.mark.asyncio
async def test_absent_file_uploads(tmp_path: Path) -> None:
    """全新容器：里面什么都没有，必须传。"""
    asset = _asset(tmp_path)
    container = _Container()

    assert await _put(container, asset) is True
    (dest, _blob), = container.put_archive_calls
    assert dest == DEST


@pytest.mark.asyncio
async def test_different_bytes_upload(tmp_path: Path) -> None:
    """镜像升级后宿主二进制换了——这条不成立的话，修复永远进不了存量容器。"""
    asset = _asset(tmp_path)
    container = _Container({f"{DEST}/blade-thing": (b"an-older-build", 0o755)})

    assert await _put(container, asset) is True
    assert len(container.put_archive_calls) == 1


@pytest.mark.asyncio
async def test_stripped_executable_bit_uploads(tmp_path: Path) -> None:
    """`chmod -x` 不改字节：只比摘要会永远跳过，平台 CLI 静默不可用。"""
    asset = _asset(tmp_path)
    container = _Container({f"{DEST}/blade-thing": (asset.source.read_bytes(), 0o644)})

    assert await _put(container, asset) is True
    assert container.files[f"{DEST}/blade-thing"][1] & 0o111


@pytest.mark.asyncio
async def test_tampered_binary_is_overwritten(tmp_path: Path) -> None:
    """**安全用例**：沙盒里被改过的二进制必须被宿主那份覆盖回去。

    这正是不能拿沙盒内的标记文件当判据的原因——标记和二进制都在 agent 的权限
    范围内，能改后者就能改前者。
    """
    asset = _asset(tmp_path, b"the-real-binary")
    container = _Container({f"{DEST}/blade-thing": (b"tampered-in-the-sandbox", 0o755)})

    assert await _put(container, asset) is True
    assert container.files[f"{DEST}/blade-thing"][0] == b"the-real-binary"


@pytest.mark.asyncio
async def test_forged_marker_cannot_suppress_the_upload(tmp_path: Path) -> None:
    """即使沙盒里放了一份"看起来对得上"的标记文件，判据也不看它。"""
    asset = _asset(tmp_path, b"the-real-binary")
    digest = hashlib.sha256(b"the-real-binary").hexdigest()
    container = _Container(
        {
            f"{DEST}/blade-thing": (b"tampered-in-the-sandbox", 0o755),
            f"{DEST}/.blade-thing.sha256": (digest.encode(), 0o644),
        }
    )

    assert await _put(container, asset) is True
    assert all(".sha256" not in command for command in container.commands)


@pytest.mark.asyncio
async def test_unreadable_container_uploads(tmp_path: Path) -> None:
    """exec 不可用（容器还没起来、命令被拒）必须退回到传。"""
    asset = _asset(tmp_path)

    class _Broken(_Container):
        def exec_run(self, cmd: list[str], **_kwargs: Any) -> SimpleNamespace:
            raise RuntimeError("exec unavailable")

    container = _Broken()
    assert await _put(container, asset) is True
    assert len(container.put_archive_calls) == 1


@pytest.mark.asyncio
async def test_partial_result_uploads(tmp_path: Path) -> None:
    """一包里有的在、有的不在：探测只报得到的那些，整包必须重传。"""
    first = _asset(tmp_path, b"first")
    second_source = tmp_path / "other-thing"
    second_source.write_bytes(b"second")
    second = SandboxAsset("other-thing", second_source, 0o755)
    container = _Container({f"{DEST}/blade-thing": (b"first", 0o755)})

    outcome = await put_assets_if_changed(
        container,
        _inline_to_thread,
        assets=(first, second),
        dest=DEST,
        read_operation="read_things",
        put_operation="install_things",
        label="things",
    )
    assert outcome.uploaded is True
    assert container.files[f"{DEST}/other-thing"][0] == b"second"


@pytest.mark.asyncio
async def test_read_precedes_the_upload(tmp_path: Path) -> None:
    """读必须在写之前：写完再读只会读到刚写进去的，永远判断不出变化。"""
    asset = _asset(tmp_path)
    order: list[str] = []

    class _Ordered(_Container):
        def exec_run(self, cmd: list[str], **kwargs: Any) -> SimpleNamespace:
            order.append("read")
            return super().exec_run(cmd, **kwargs)

        def put_archive(self, path: str, data: bytes) -> bool:
            order.append("put")
            return super().put_archive(path, data)

    container = _Ordered()
    await _put(container, asset)
    assert order == ["read", "put"]


@pytest.mark.asyncio
async def test_no_marker_file_is_written(tmp_path: Path) -> None:
    """归档里不再夹带标记文件——留着只会诱使后来的人重新拿它当判据。"""
    asset = _asset(tmp_path)
    container = _Container()
    await _put(container, asset)

    (_dest, blob), = container.put_archive_calls
    with tarfile.open(fileobj=io.BytesIO(blob)) as tar:
        assert tar.getnames() == ["blade-thing"]


def test_archive_preserves_content_and_mode(tmp_path: Path) -> None:
    asset = _asset(tmp_path, b"payload-bytes")
    blob = build_asset_archive((asset,))
    with tarfile.open(fileobj=io.BytesIO(blob)) as tar:
        member = tar.getmember("blade-thing")
        assert member.mode & 0o111
        extracted = tar.extractfile(member)
        assert extracted is not None and extracted.read() == b"payload-bytes"


# --- 探测输出解析 ----------------------------------------------------------


@pytest.mark.asyncio
async def test_probe_parsing_ignores_noise() -> None:
    """空行和 stderr 混进来的内容不能带歪结果。"""
    path = "/usr/local/bin/thing"
    digest = "d" * 64

    class _Noisy:
        def exec_run(self, cmd: list[str], **_kwargs: Any) -> SimpleNamespace:
            return SimpleNamespace(
                exit_code=0,
                output=(
                    f"755 {digest} {path}\n"
                    "\n"
                    "stat: cannot stat '/usr/local/bin/missing'\n"
                    "not-a-mode deadbeef /usr/local/bin/other\n"
                ).encode(),
            )

    present = await container_file_states(
        _Noisy(),
        _inline_to_thread,
        paths=[path, "/usr/local/bin/missing"],
        operation="read_noisy",
    )
    assert present == {path: FileState(digest=digest, mode=0o755)}


@pytest.mark.asyncio
async def test_no_paths_needs_no_exec() -> None:
    class _Never:
        def exec_run(self, *_args: Any, **_kwargs: Any) -> SimpleNamespace:
            raise AssertionError("不该为空列表发 exec")

    assert await container_file_states(
        _Never(), _inline_to_thread, paths=[], operation="read_nothing"
    ) == {}


# --- 上传并发上界 ----------------------------------------------------------


@pytest.mark.asyncio
async def test_upload_bound_queues_on_the_loop_not_in_a_pool_thread(
    tmp_path: Path,
) -> None:
    """名额要在事件循环上等，等到了才占线程。

    第一版拿的是 ``threading.Semaphore``，而且是在已经跑在 Docker 池上的那个
    worker 里拿——升级潮下 64 个 Docker 线程里会有 60 个停在 acquire() 上，容器
    启动、探活和命令执行全排在"还没开始跑的上传"后面，正是这个池子要消除的东西。

    这里用"同时进入线程派发的数量"来量：名额如果在派发之前拿，就永远不会超过
    上界；如果在派发之后拿，8 个请求会一次性全部进来。
    """
    inflight = 0
    peak = 0
    release = asyncio.Event()

    async def tracking_call(fn: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal inflight, peak
        # 只数上传那一段：探测阶段（算宿主摘要、读容器状态）本来就不受上界约束，
        # 它们便宜且必须并行。
        if getattr(fn, "__name__", "") != "_build_and_send":
            return fn(*args, **kwargs)
        inflight += 1
        peak = max(peak, inflight)
        try:
            await release.wait()  # 把上传按住，逼出并发峰值
            return fn(*args, **kwargs)
        finally:
            inflight -= 1

    async def one(index: int) -> None:
        source = tmp_path / f"bin-{index}"
        source.write_bytes(f"payload-{index}".encode())
        await put_assets_if_changed(
            _Container(),
            tracking_call,
            assets=(SandboxAsset(f"bin-{index}", source, 0o755),),
            dest=DEST,
            read_operation="read_bound",
            put_operation="install_bound",
            label="bound",
        )

    tasks = [asyncio.create_task(one(i)) for i in range(8)]
    # 让它们都跑到被按住的那一步
    for _ in range(50):
        await asyncio.sleep(0)
    held = peak
    release.set()
    await asyncio.gather(*tasks)

    limit = _docker_assets._MAX_CONCURRENT_UPLOADS
    assert held <= limit, f"同时占了 {held} 个线程，上界是 {limit}——名额没在循环上等"


# --- 供 daemon 重启判定使用的返回值 -------------------------------------


@pytest.mark.asyncio
async def test_outcome_reports_both_sides_of_the_comparison(tmp_path: Path) -> None:
    """browserd / appmirrord 靠这两个访问器决定要不要重启进程。

    它们以前各自再探一次容器才拿得到 previous——那条平行实现正是 mode 判据和
    上传并发上界连着漏两轮的地方。现在这次探测的结果直接还给调用方。
    """
    asset = _asset(tmp_path, b"new-bytes")
    path = f"{DEST}/blade-thing"

    fresh = _Container()
    outcome = await put_assets_if_changed(
        fresh,
        _inline_to_thread,
        assets=(asset,),
        dest=DEST,
        read_operation="read_thing",
        put_operation="install_thing",
        label="thing",
    )
    assert outcome.uploaded is True
    assert outcome.digest(path) == hashlib.sha256(b"new-bytes").hexdigest()
    assert outcome.previous_digest(path) is None  # 全新容器

    stale = _Container({path: (b"old-bytes", 0o755)})
    outcome = await put_assets_if_changed(
        stale,
        _inline_to_thread,
        assets=(asset,),
        dest=DEST,
        read_operation="read_thing",
        put_operation="install_thing",
        label="thing",
    )
    assert outcome.uploaded is True
    assert outcome.previous_digest(path) == hashlib.sha256(b"old-bytes").hexdigest()
    assert outcome.previous_digest(path) != outcome.digest(path)  # → 要重启

    same = _Container({path: (b"new-bytes", 0o755)})
    outcome = await put_assets_if_changed(
        same,
        _inline_to_thread,
        assets=(asset,),
        dest=DEST,
        read_operation="read_thing",
        put_operation="install_thing",
        label="thing",
    )
    assert outcome.uploaded is False
    assert outcome.previous_digest(path) == outcome.digest(path)  # → 不重启


@pytest.mark.asyncio
async def test_mode_repair_alone_does_not_look_like_a_new_binary(tmp_path: Path) -> None:
    """只是权限被改掉时要修回来，但不该触发 daemon 重启——字节没变。"""
    asset = _asset(tmp_path, b"same-bytes")
    path = f"{DEST}/blade-thing"
    container = _Container({path: (b"same-bytes", 0o644)})

    outcome = await put_assets_if_changed(
        container,
        _inline_to_thread,
        assets=(asset,),
        dest=DEST,
        read_operation="read_thing",
        put_operation="install_thing",
        label="thing",
    )
    assert outcome.uploaded is True
    assert container.files[path][1] & 0o111
    assert outcome.previous_digest(path) == outcome.digest(path)
