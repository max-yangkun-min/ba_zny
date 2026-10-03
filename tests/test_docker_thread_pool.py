"""Docker API 调用必须跑在自己的线程池上，不占默认 executor。

默认 executor 是 ``min(32, cpu_count + 4)``，而聊天热路径（JSONL 解析、投影
构建、prompt 组装）也在上面。沙盒起一个容器要发十几个阻塞 Docker 调用，几十
个会话同时启动就能把默认池排满，聊天轮次排在后面——表现是会话建出来了却迟迟
不出事件，而 CPU 很低。

这组用例钉住的规则只有一句，没有第三种去处：

    **Docker 调用归 Docker 池，本层其余阻塞调用归 support 池，默认 executor 上
    不留任何东西。**

未登记的派发一律判失败。批量替换 to_thread 时最容易出的错就是把非 Docker 的阻塞
工作顺手扫进 Docker 池，线上 review 连着三轮各抓到一处，靠人眼复查挡不住。
"""

from __future__ import annotations

import ast
import asyncio
import threading
from pathlib import Path

import pytest

from blade_agent.host.sandbox import _docker_client
from blade_agent.host.sandbox._docker_threads import (
    DOCKER_API_MAX_WORKERS,
    docker_to_thread,
    sandbox_support_to_thread,
)

_SANDBOX_DIR = Path(_docker_client.__file__).parent

#: 不属于 Docker API 的两个模块：``local.py`` 起本地子进程，``sandbox.py`` 的
#: ``_grep`` 读文件系统。它们留在默认 executor 上是对的——不是它们把循环饿死的，
#: 搬过来只会让这个池子的容量规划失去意义。
_NON_DOCKER_MODULES = {"local.py", "sandbox.py"}


def _docker_modules() -> list[Path]:
    """默认全扫，例外显式列出。

    原先按 ``docker`` / ``_docker`` 前缀挑文件，于是 ``io_limits.py`` 整个漏在
    扫描外——而它里面全是 Docker 调用。文件名不是判据，内容才是；宁可多扫几个
    没有线程派发的模块（它们自然不产生任何条目），也不要靠命名约定决定覆盖面。
    """
    return sorted(
        path
        for path in _SANDBOX_DIR.glob("*.py")
        if path.name not in _NON_DOCKER_MODULES and path.name != "__init__.py"
    )


#: 把同步调用送进线程的几个入口。
_DISPATCHERS = {
    "asyncio.to_thread": "default",
    "to_thread": "docker",  # 模块/局部别名，指向 docker_to_thread
    "_to_thread": "docker",
    "docker_to_thread": "docker",
    "sandbox_support_to_thread": "support",
    # _docker_assets 把派发入口作为参数传进来，局部统一叫 call；默认就是
    # docker_to_thread，调用方可以换成自己的（测试里是同步执行）。
    "call": "docker",
}

#: 一眼就是 Docker API 的调用目标前缀，自动归类，不必逐条登记。
_DOCKER_TARGET_PREFIXES = (
    "container.",
    "client.",
    "api.",
    "volume.",
    "execution.container.",
    "self._get_client()",
    "get_client()",
)

#: 不是 Docker API、必须显式表态的目标 -> 允许的池子。
#:
#: 这张表是本文件的重点。真正的规则不是"模块里不许出现 asyncio.to_thread"，而是
#: **Docker 调用归 Docker 池，不是 Docker 的不许占它**。批量替换 to_thread 时最容易
#: 出的错就是把非 Docker 的阻塞工作顺手扫进来——这个 PR 里线上 review 连着两轮各
#: 抓到一处（appmirrord 的 httpx 登记、后台日志读取）。
#:
#: 没登记的目标一律判失败：新增调用必须先想清楚它属于哪一类，而不是等 review 抓。
_NON_DOCKER_TARGETS = {
    # 对沙盒内 daemon 的同步 HTTP（各带 2 秒超时），见 _docker_threads 的说明。
    "_ensure_appmirrord_session_token_locked": "support",
    "read_appmirrord_host_port": "support",
    "resolver": "support",
    # 新建持久容器前按用户重新预留端口块：数据库查询，不是 Docker 调用。
    "self._port_bindings_resolver": "support",
    # Runner token derivation reads the service key; user guards enumerate DB
    # sessions and flock their host sidecars. Neither is a Docker operation.
    "self._daemon_token_resolver": "support",
    "acquire": "support",
    # 删除容器后释放端口块：数据库写入。
    "release_port_block": "support",
    # 用户级端口生命周期文件锁：宿主文件 flock，非阻塞短轮询。
    "_acquire": "support",
    # 宿主文件读取，日志可涨到容器 2 GiB 预算。
    "_read": "support",
    # 宿主控制目录的递归删除：前台执行结束和取消清理各一处，和 Docker daemon
    # 无关，不许占 Docker 池。
    "shutil.rmtree": "support",
    # 后台任务控制目录的建目录 + 原子写，纯宿主文件操作。
    "bg.prepare_task_dir": "support",
    # appmirrord 宿主端口落盘，纯宿主文件写。
    "_write_appmirrord_port_files": "support",
    # 在 server 里接 RuntimeSandboxLimitsStore，会同步查一次 UserDB。
    "self._current_io_policy": "support",
    # 挂载策略只读宿主标记和用户目录，不访问 Docker daemon。
    "self._home_mount_policy_check": "support",
    # 下面这些是某次 Docker 操作自身的步骤（读宿主产物、打包、解包、算参数），
    # 紧挨着它们的 Docker 调用跑，拆到别的池子只会多一次调度。
    # 构造/取回进程级 Docker 客户端：首次会向 daemon 发一次版本协商请求，本身
    # 就是一次 Docker 往返，归 Docker 池。
    "get_process_docker_client": "docker",
    "self._get_client": "docker",
    "self._validate_temporary_container": "docker",  # inspects server mounts to resolve bind sources
    "read_persistent_container_version": "docker",  # inspects the user's container
    "resolve_newest_local_sandbox_image": "docker",
    "self._cache_image_digest": "docker",
    "_expected_states": "docker",
    "_build_and_send": "docker",
    "read_archive": "docker",
    "timed_call": "docker",
    "_record_appmirrord_boot_id": "docker",
    "persistent_container_mount_mismatch_detail": "docker",
    "self._post_host_resources": "docker",
    "self._fresh_io_create_options": "docker",
    "self._run_container_with_io_fallback": "docker",
    "local_upgrade_target": "docker",  # local image list/inspect
    "upgrade_sleeping_container": "docker",  # inspect/create/remove/rename transaction
}


def _dispatch_name(node: ast.Call) -> str | None:
    func = node.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        rendered = ast.unparse(func)
        return rendered if rendered in _DISPATCHERS else func.attr
    return None


def _dispatches(path: Path) -> list[tuple[int, str, str]]:
    """``(行号, 池子, 调用目标)``，只收真正的线程派发。"""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: list[tuple[int, str, str]] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        name = _dispatch_name(node)
        pool = _DISPATCHERS.get(name) if name else None
        if pool is None:
            continue
        found.append((node.lineno, pool, ast.unparse(node.args[0])))
    return found


def _looks_like_docker(target: str) -> bool:
    return any(
        target.startswith(prefix) or f".{prefix}" in target
        for prefix in _DOCKER_TARGET_PREFIXES
    ) or ".containers." in target


def test_scan_covers_the_docker_modules() -> None:
    """扫描范围本身要盯住：新增的 Docker 模块必须自动进来。"""
    names = {path.name for path in _docker_modules()}
    assert {
        "docker.py",
        "_docker_browserd.py",
        "_docker_appmirrord.py",
        "io_limits.py",  # 不以 docker 开头，但满是 Docker 调用
    } <= names
    assert names.isdisjoint(_NON_DOCKER_MODULES)


def test_docker_calls_use_the_docker_pool() -> None:
    """Docker API 调用不得落在默认 executor 上（聊天热路径在那儿）。"""
    offenders = []
    for path in _docker_modules():
        for lineno, pool, target in _dispatches(path):
            if _looks_like_docker(target) and pool != "docker":
                offenders.append(f"{path.name}:{lineno} {target} -> {pool}")
    assert offenders == [], (
        "这些 Docker 调用没走 docker_to_thread，会和聊天热路径抢线程：" f"{offenders}"
    )


def test_non_docker_work_stays_off_the_docker_pool() -> None:
    """非 Docker 的阻塞工作必须显式表态，未登记的一律失败。"""
    wrong_pool, unclassified = [], []
    for path in _docker_modules():
        for lineno, pool, target in _dispatches(path):
            if _looks_like_docker(target):
                continue
            expected = _NON_DOCKER_TARGETS.get(target)
            if expected is None:
                unclassified.append(f"{path.name}:{lineno} {target}")
            elif expected != pool:
                wrong_pool.append(
                    f"{path.name}:{lineno} {target} -> {pool}（应为 {expected}）"
                )
    assert unclassified == [], (
        "这些线程派发没在 _NON_DOCKER_TARGETS 里表态。它是 Docker 操作的一步，"
        f"还是该让出 Docker 池？登记后再合：{unclassified}"
    )
    assert wrong_pool == [], f"池子选错：{wrong_pool}"


def test_nothing_in_this_layer_is_left_on_the_default_executor() -> None:
    """默认 executor 是聊天热路径的（4 核部署约 8 线程），本层不许再占它。

    这条是三轮 review 反复踩的那个坑的收口：规则只有两类去处，没有"留在原地"
    这个选项。
    """
    offenders = [
        f"{path.name}:{lineno} {target}"
        for path in _docker_modules()
        for lineno, pool, target in _dispatches(path)
        if pool == "default"
    ]
    assert offenders == [], (
        "这些还在默认 executor 上，会挤聊天热路径；按性质选 docker 或 support 池："
        f"{offenders}"
    )


def test_the_classification_table_has_no_dead_entries() -> None:
    """表里的条目必须都还对应真实调用，否则它只是在积累噪音。"""
    live = {
        target
        for path in _docker_modules()
        for _lineno, _pool, target in _dispatches(path)
    }
    stale = sorted(set(_NON_DOCKER_TARGETS) - live)
    assert stale == [], f"这些登记项已经没有对应调用了，删掉：{stale}"


@pytest.mark.asyncio
async def test_docker_to_thread_runs_on_the_docker_pool() -> None:
    on_docker_pool = await docker_to_thread(
        lambda: threading.current_thread().name.startswith("blade-docker-api")
    )
    assert on_docker_pool

    on_default_pool = await asyncio.to_thread(
        lambda: threading.current_thread().name.startswith("blade-docker-api")
    )
    assert not on_default_pool, "默认 executor 不应该复用 Docker 池的线程名"


@pytest.mark.asyncio
async def test_docker_to_thread_propagates_arguments_and_errors() -> None:
    """``asyncio.to_thread`` 的替身，位置参数、关键字参数和异常都要照原样透传。"""
    assert await docker_to_thread(lambda a, b, c=0: a + b + c, 1, 2, c=3) == 6

    def boom() -> None:
        raise ValueError("boom")

    with pytest.raises(ValueError, match="boom"):
        await docker_to_thread(boom)


@pytest.mark.asyncio
async def test_sandbox_http_runs_on_its_own_pool() -> None:
    """沙盒内 daemon 的 HTTP 等待既不占默认池，也不占 Docker 池。"""
    where = await sandbox_support_to_thread(lambda: threading.current_thread().name)
    assert where.startswith("blade-sandbox-support")

    on_docker = await docker_to_thread(lambda: threading.current_thread().name)
    assert on_docker.startswith("blade-docker-api")


def test_docker_client_pool_matches_the_thread_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """SDK 连接池必须跟线程数一致，否则排队只是从 executor 下移到 urllib3。"""
    import docker

    captured: dict[str, object] = {}

    def fake_from_env(**kwargs: object) -> object:
        captured.update(kwargs)
        return object()

    monkeypatch.setattr(docker, "from_env", fake_from_env)
    monkeypatch.setattr(_docker_client, "_client", None)
    monkeypatch.setattr(
        _docker_client, "instrument_docker_client", lambda client: client
    )

    _docker_client.get_process_docker_client()

    assert captured["max_pool_size"] == DOCKER_API_MAX_WORKERS
