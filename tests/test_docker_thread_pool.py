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
import threading
from pathlib import Path

import pytest

from blade_agent.host.sandbox import _docker_client
from blade_agent.host.sandbox._docker_threads import (
    docker_to_thread,
    sandbox_support_to_thread,
)

_SANDBOX_DIR = Path(_docker_client.__file__).parent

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


_DISPATCHERS = {
    "asyncio.to_thread": "default",
    "to_thread": "docker",
    "_to_thread": "docker",
    "docker_to_thread": "docker",
    "sandbox_support_to_thread": "support",
    "call": "docker",
}

_DOCKER_TARGET_PREFIXES = (
    "container.",
    "client.",
    "api.",
    "volume.",
    "execution.container.",
    "self._get_client()",
    "get_client()",
)

_NON_DOCKER_TARGETS = {
    "resolver": "support",
    "self._port_bindings_resolver": "support",
    "self._daemon_token_resolver": "support",
    "acquire": "support",
    "release_port_block": "support",
    "_acquire": "support",
    "_read": "support",
    "shutil.rmtree": "support",
    "bg.prepare_task_dir": "support",
    "binary_path.read_bytes": "support",
    "binary_path.is_file": "support",
    "binary_for_architecture": "support",
    "selected.read_bytes": "support",
    "asset.source.read_bytes": "support",
    "source.read_bytes": "support",
    "_builtin_fingerprint": "support",
    "builtin_skills_root": "support",
    "resolve_blade_cli_binary": "support",
    "_build_tar": "support",
    "self.stage_wrapper": "support",
    "path.parent.mkdir": "support",
    "os.open": "support",
    "write": "support",
    "read": "support",
    "self._current_io_policy": "support",
    "self._home_mount_policy_check": "support",
    "get_process_docker_client": "docker",
    "self._get_client": "docker",
    "self._validate_temporary_container": "docker",
    "read_persistent_container_version": "docker",
    "resolve_newest_local_sandbox_image": "docker",
    "self._cache_image_digest": "docker",
    "_expected_states": "docker",
    "_build_and_send": "docker",
    "read_archive": "docker",
    "timed_call": "docker",
    "persistent_container_mount_mismatch_detail": "docker",
    "self._post_host_resources": "docker",
    "self._fresh_io_create_options": "docker",
    "self._run_container_with_io_fallback": "docker",
    "local_upgrade_target": "docker",
    "upgrade_sleeping_container": "docker",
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


@pytest.mark.asyncio
async def test_sandbox_http_runs_on_its_own_pool() -> None:
    """沙盒内 daemon 的 HTTP 等待既不占默认池，也不占 Docker 池。"""
    where = await sandbox_support_to_thread(lambda: threading.current_thread().name)
    assert where.startswith("blade-sandbox-support")

    on_docker = await docker_to_thread(lambda: threading.current_thread().name)
    assert on_docker.startswith("blade-docker-api")
