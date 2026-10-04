"""``async def`` 里不许直接做文件系统遍历和整树删除。

server 的每个 worker 是单进程单事件循环。``async def`` 里一次 ``rglob`` 或
``rmtree`` 会让该 worker 上所有并发请求、WebSocket 推送和 agent 调度一起停摆，
而且代价随目录规模增长——生产 ``/app/workspace`` 曾有 142481 个文件 / 2.7G
（#2055）。这类缺陷不会报错，只表现为"偶尔很慢"，靠人眼 review 挡不住：#2055
用同样的扫描一次就抓出 5 处，而那轮扫描只覆盖了 ``routes/``。

所以这里**没有白名单**。要在 ``async def`` 里读目录，就把那段抽成同步函数，用
``await asyncio.to_thread(...)`` 调用——仓库里到处都是这个写法。只有在同步
``def`` 里才可以直接写（FastAPI 会把同步路由放进线程池，见
``routes/sessions_files.py`` 的 ``preview_sqlite``）。
"""

from __future__ import annotations

import ast
from pathlib import Path

import blade_agent.server as server_pkg

_SERVER_DIR = Path(server_pkg.__file__).parent

#: 会随目录规模变慢的阻塞调用。按名字认，不看接收者类型——``Path``、``os``、
#: ``shutil`` 各有一套，而 AST 里推不出接收者是什么。
_BLOCKING_NAMES = frozenset(
    {
        "iterdir",
        "rglob",
        "glob",
        "walk",
        "listdir",
        "scandir",
        "copytree",
        "rmtree",
    }
)

#: 把同步调用送进线程的入口。出现在这几个调用里的名字不算违规。
_DISPATCHERS = frozenset({"to_thread", "run_in_executor", "run_in_threadpool"})


def _called_name(node: ast.Call) -> str:
    func = node.func
    if isinstance(func, ast.Attribute):
        return func.attr
    if isinstance(func, ast.Name):
        return func.id
    return ""


def _violations_in(tree: ast.AST, path: Path) -> list[str]:
    found: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.AsyncFunctionDef):
            continue
        # 只看这个 async 函数自己的函数体。嵌套的 def / lambda 有自己的上下文，
        # 而"抽成嵌套同步函数再 to_thread"正是推荐的修法。
        stack: list[ast.AST] = list(node.body)
        while stack:
            current = stack.pop()
            if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                continue
            if isinstance(current, ast.Call):
                name = _called_name(current)
                if name in _DISPATCHERS:
                    continue
                if name in _BLOCKING_NAMES:
                    found.append(
                        f"{path}:{current.lineno} async def {node.name}() "
                        f"直接调用 {name}()"
                    )
            stack.extend(ast.iter_child_nodes(current))
    return found


def test_no_blocking_filesystem_calls_in_async_defs() -> None:
    violations: list[str] = []
    for path in sorted(_SERVER_DIR.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
        violations.extend(_violations_in(tree, path))
    assert not violations, (
        "async def 里禁止直接遍历或删除目录，请抽成同步函数并 await "
        "asyncio.to_thread(...)：\n" + "\n".join(violations)
    )


_FILE_IO_NAMES = frozenset(
    {
        "read_text",
        "read_bytes",
        "write_text",
        "write_bytes",
        "copyfile",
        "copy2",
        "open",
    }
)
_SESSION_LOOKUPS = frozenset(
    {
        "_get_owned_session",
        "_get_readable_session",
        "_get_session_or_404",
        "_owned_session",
    }
)


def _called_func_name(func: ast.expr) -> str:
    return (
        func.id
        if isinstance(func, ast.Name)
        else func.attr
        if isinstance(func, ast.Attribute)
        else ""
    )


def _is_store_factory(func: ast.expr) -> bool:
    name = _called_func_name(func)
    return name == "get_user_db" or (
        name.startswith("get_") and name.endswith(("_store", "_index"))
    )


def _route_nodes(node: ast.AST):
    """同模块函数本体；同步闭包和线程调度的参数由 worker 执行。"""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        if (
            isinstance(child, ast.Call)
            and _called_func_name(child.func) in _DISPATCHERS
        ):
            continue
        yield child
        yield from _route_nodes(child)


def _route_blocking_calls(tree: ast.Module):
    funcs = {
        n.name: n
        for n in tree.body
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    }
    blocking_helpers = set(_SESSION_LOOKUPS)

    def calls(function):
        nodes = list(_route_nodes(function))
        store_names: set[str] = set()
        arguments = function.args
        defaults = list(
            zip(arguments.args[-len(arguments.defaults) :], arguments.defaults)
        )
        defaults.extend(zip(arguments.kwonlyargs, arguments.kw_defaults))
        for arg, default in defaults:
            if (
                isinstance(default, ast.Call)
                and _called_func_name(default.func) == "Depends"
                and default.args
                and _is_store_factory(default.args[0])
            ):
                store_names.add(arg.arg)
        for n in nodes:
            if (
                isinstance(n, (ast.Assign, ast.AnnAssign))
                and isinstance(n.value, ast.Call)
                and _is_store_factory(n.value.func)
            ):
                for target in n.targets if isinstance(n, ast.Assign) else [n.target]:
                    if isinstance(target, ast.Name):
                        store_names.add(target.id)
        out = []
        for n in nodes:
            if not isinstance(n, ast.Call):
                continue
            fn = n.func
            hit = _called_func_name(fn) in _FILE_IO_NAMES | blocking_helpers
            if isinstance(fn, ast.Attribute):
                recv = fn.value
                hit |= isinstance(recv, ast.Name) and recv.id in store_names
                hit |= isinstance(recv, ast.Call) and _is_store_factory(recv.func)
            if hit:
                out.append(n)
        return out

    # 同步 helper 的调用链求不动点；跨模块与 SessionManager 不扩展。
    while True:
        more = {
            k for k, f in funcs.items() if isinstance(f, ast.FunctionDef) and calls(f)
        } - blocking_helpers
        if not more:
            break
        blocking_helpers |= more
    return funcs, calls


def test_no_sync_database_or_file_io_in_async_routes() -> None:
    violations = []
    for path in sorted(_SERVER_DIR.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
        functions, calls = _route_blocking_calls(tree)
        for function in functions.values():
            if not isinstance(function, ast.AsyncFunctionDef):
                continue
            if not any(
                isinstance(decorator, ast.Call)
                and isinstance(decorator.func, ast.Attribute)
                and _called_func_name(decorator.func.value) == "router"
                for decorator in function.decorator_list
            ):
                continue
            violations.extend(
                f"{path}:{call.lineno} async def {function.name}() 直接调用 {_called_name(call)}()"
                for call in calls(function)
            )
    assert not violations, "同步查库和整文件 IO 必须在线程中执行：\n" + "\n".join(
        violations
    )
