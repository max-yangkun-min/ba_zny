"""`engine.chat` 服务门面。

拆分自 engine.py 以控制单文件行数（CI 强制 ≤ 900 行）。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from blade_agent.core.events import EventHandler

from .orchestrator.chat_types import ChatResult

if TYPE_CHECKING:
    from blade_agent.core.protocols.tool_host import ToolApproval

    from .knowledge_base import KnowledgeBaseSelection
    from .topic_assets import TopicAssetSelection

    from .engine import Engine


class ChatService:
    """把 `engine.chat(...)` 与 `engine.chat.emit_partner_skill_installed(...)`
    合并到同一个 callable-like 对象上。"""

    def __init__(self, engine: "Engine") -> None:
        self._engine = engine

    async def __call__(
        self,
        session_id: str,
        message: Any,
        *,
        model_override: str | None = None,
        thinking_override: bool | None = None,
        reasoning_level_override: str | None = None,
        branch_tip: str | None = None,
        display_message: Any | None = None,
        event_handler: EventHandler | None = None,
        askuser_answer: dict[str, Any] | None = None,
        registry_token: str | None = None,
        tool_approval_override: "ToolApproval | None" = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        submit_result_validator: Any | None = None,
        compaction_ratio: float | None = None,
        start_reason: str = "user",
        app_runtime_note: str | None = None,
        kb_note: KnowledgeBaseSelection | None = None,
        topic_asset_refs: list[dict[str, str]] | None = None,
        topic_asset_note: TopicAssetSelection | None = None,
        room_note: str | None = None,
    ) -> ChatResult:
        return await self._engine._chat(
            session_id,
            message,
            model_override=model_override,
            thinking_override=thinking_override,
            reasoning_level_override=reasoning_level_override,
            branch_tip=branch_tip,
            display_message=display_message,
            event_handler=event_handler,
            askuser_answer=askuser_answer,
            registry_token=registry_token,
            tool_approval_override=tool_approval_override,
            headless=headless,
            output_schema=output_schema,
            submit_result_validator=submit_result_validator,
            compaction_ratio=compaction_ratio,
            start_reason=start_reason,
            app_runtime_note=app_runtime_note,
            kb_note=kb_note,
            topic_asset_refs=topic_asset_refs,
            topic_asset_note=topic_asset_note,
            room_note=room_note,
        )

    def emit_partner_skill_installed(
        self,
        session_id: str,
        *,
        name: str,
        file_count: int,
    ) -> None:
        self._engine._chat_orchestrator.emit_partner_skill_installed(
            session_id,
            name=name,
            file_count=file_count,
        )
