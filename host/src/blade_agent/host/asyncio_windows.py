"""在 Windows 上为 ``asyncio.create_subprocess_*`` 选用可用的默认事件循环策略。

Windows 下若使用 :class:`asyncio.SelectorEventLoop`，``asyncio`` 不提供子进程传输，
会在 ``BaseEventLoop.subprocess_exec`` 处抛出 :exc:`NotImplementedError`，
必须使用 :class:`asyncio.ProactorEventLoop`。

应在进程中「首个事件循环创建之前」调用一次 :func:`configure_windows_subprocess_asyncio`，
例如：服务端加载 factory、TUI 执行 ``asyncio.run``、pytest-asyncio 打点前。
"""

from __future__ import annotations

import asyncio
import sys


def configure_windows_subprocess_asyncio() -> None:
    if sys.platform != "win32":
        return
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
