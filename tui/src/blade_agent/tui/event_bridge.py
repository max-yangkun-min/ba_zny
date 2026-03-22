"""Bridge between Engine EventHandler and Textual App messages."""

from __future__ import annotations

from typing import TYPE_CHECKING

from textual.message import Message

from blade_agent.core.events import Event

if TYPE_CHECKING:
    from textual.app import App


# Tool name display mapping (English -> Chinese)
TOOL_NAME_MAP: dict[str, str] = {
    "Bash": "执行命令",
    "Read": "读取文件",
    "Write": "写入文件",
    "Edit": "编辑文件",
    "Agent": "派生智能体",
    "AskUserQuestion": "提问用户",
    "TaskCreate": "创建任务",
    "TaskUpdate": "更新任务",
    "TaskList": "任务列表",
    "TaskOutput": "任务输出",
    "TaskStop": "停止任务",
    "plan": "生成计划",
    "sync_plan_task": "同步任务",
}


def display_tool_name(name: str) -> str:
    return TOOL_NAME_MAP.get(name, name)


class AgentEvent(Message):
    """Wraps an Engine Event as a Textual Message."""

    def __init__(self, event: Event) -> None:
        super().__init__()
        self.event = event


class TextualEventBridge:
    """EventHandler that forwards Engine events to a Textual App via call_from_thread."""

    def __init__(self, app: App) -> None:
        self._app = app

    def on_event(self, event: Event) -> None:
        try:
            self._app.call_from_thread(self._app.post_message, AgentEvent(event))
        except Exception:
            pass
