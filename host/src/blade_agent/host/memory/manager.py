"""Memory Manager Agent with a constrained tool space."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig

from .lexical import LexicalMemoryService
from .store import MEMORY_CONTENT_MAX_LENGTH, MemoryStore
from .transcript import memory_message

_MAX_TOOL_CALLS = 6


@dataclass(frozen=True, slots=True)
class MemoryManagerContext:
    session_id: str
    user_id: str | None
    biz_role_owner: str | None = None
    skill_names: tuple[str, ...] = ()
    messages: tuple[dict[str, Any], ...] = ()


@dataclass(slots=True)
class MemoryManagerResult:
    actions: list[dict[str, Any]] = field(default_factory=list)
    finish_reason: str = ""
    tool_calls: int = 0


def memory_manager_tool_schemas() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": "search_memory",
                "description": "Search old memory or skill comments before replacing or appending.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "record_type": {"type": "string", "enum": ["memory", "skill_comment"]},
                        "scope": {"type": "string", "enum": ["user", "biz_role", "skill_comment"]},
                        "owner": {"type": "string"},
                        "query": {"type": "string"},
                        "topic": {"type": "string"},
                        "include_disabled": {"type": "boolean"},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20},
                    },
                    "required": ["record_type", "scope", "owner", "query"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "write_memory",
                "description": "Add, replace, or append user memory, BizRole memory, or Skill Comment.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["add", "replace", "append"]},
                        "record_type": {"type": "string", "enum": ["memory", "skill_comment"]},
                        "scope": {"type": "string", "enum": ["user", "biz_role", "skill_comment"]},
                        "owner": {"type": "string"},
                        "topic": {"type": "string"},
                        "type": {"type": "string", "enum": ["feedback", "experience"]},
                        "content": {"type": "string"},
                        "target_memory_id": {"type": "integer"},
                        "reason": {"type": "string"},
                    },
                    "required": ["action", "record_type", "scope", "owner", "type", "content", "reason"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "finish",
                "description": "Finish when there is nothing worth writing or all writes are done.",
                "parameters": {
                    "type": "object",
                    "properties": {"reason": {"type": "string"}},
                    "required": ["reason"],
                },
            },
        },
    ]


class MemoryManagerAgent:
    def __init__(
        self,
        *,
        llm: LLMClient,
        service: LexicalMemoryService,
        store: MemoryStore,
        config: LLMRequestConfig | None = None,
        max_tool_calls: int = _MAX_TOOL_CALLS,
    ) -> None:
        self._llm = llm
        self._service = service
        self._store = store
        self._config = config
        self._max_tool_calls = max_tool_calls

    async def run(self, context: MemoryManagerContext) -> MemoryManagerResult:
        messages = [
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(_context_payload(context), ensure_ascii=False)},
        ]
        result = MemoryManagerResult()
        candidate_ids: set[int] = set()

        for _ in range(self._max_tool_calls):
            response = await self._llm.complete(
                messages,
                tools=memory_manager_tool_schemas(),
                config=self._config,
            )
            messages.append(response)
            tool_calls = response.get("tool_calls") or []
            if not tool_calls:
                result.finish_reason = str(response.get("content") or "no_tool_call")
                return result

            for tool_call in tool_calls:
                result.tool_calls += 1
                name, args = _decode_tool_call(tool_call)
                try:
                    if name == "search_memory":
                        payload = self._search(args, context, candidate_ids)
                    elif name == "write_memory":
                        payload = self._write(args, context, candidate_ids)
                        result.actions.append(payload)
                    elif name == "finish":
                        result.finish_reason = str(args.get("reason") or "")
                        messages.append(_tool_message(tool_call, {"ok": True}))
                        return result
                    else:
                        payload = {"ok": False, "error": f"unknown tool: {name}"}
                except Exception as exc:
                    payload = {"ok": False, "error": str(exc)}
                messages.append(_tool_message(tool_call, payload))

        result.finish_reason = "max_tool_calls_exceeded"
        return result

    def _search(
        self,
        args: dict[str, Any],
        context: MemoryManagerContext,
        candidate_ids: set[int],
    ) -> dict[str, Any]:
        record_type = str(args.get("record_type") or "memory")
        scope = str(args.get("scope") or "")
        owner = str(args.get("owner") or "")
        self._validate_scope(record_type=record_type, scope=scope, owner=owner, context=context)

        limit = int(args.get("limit") or 8)
        keyword = str(args.get("query") or "").strip() or None
        topic = str(args.get("topic") or "").strip() or None
        items, _ = self._store.list_page(
            context.user_id,
            include_all_users=scope == "biz_role",
            record_type=record_type,
            scope=scope,
            owner=owner,
            topic=topic,
            keyword=keyword,
            status=None if args.get("include_disabled") else "active",
            limit=limit,
        )
        if not items and (topic or keyword):
            items, _ = self._store.list_page(
                context.user_id,
                include_all_users=scope == "biz_role",
                record_type=record_type,
                scope=scope,
                owner=owner,
                status=None if args.get("include_disabled") else "active",
                limit=limit,
            )
        for item in items:
            candidate_ids.add(int(item["id"]))
        return {
            "ok": True,
            "items": [
                {
                    "memory_id": item["id"],
                    "record_type": item.get("record_type"),
                    "scope": item.get("scope"),
                    "owner": item.get("owner"),
                    "topic": item.get("topic"),
                    "content": item.get("content"),
                    "disabled": bool(item.get("disabled")),
                }
                for item in items
            ],
        }

    def _write(
        self,
        args: dict[str, Any],
        context: MemoryManagerContext,
        candidate_ids: set[int],
    ) -> dict[str, Any]:
        record_type = str(args.get("record_type") or "memory")
        scope = str(args.get("scope") or "")
        owner = str(args.get("owner") or "")
        action = str(args.get("action") or "add")
        self._validate_scope(record_type=record_type, scope=scope, owner=owner, context=context)

        target = args.get("target_memory_id")
        if action == "replace":
            if not isinstance(target, int) or target not in candidate_ids:
                return {"ok": False, "error": "replace target must come from search_memory"}

        content = str(args.get("content") or "").strip()
        if not content:
            return {"ok": False, "error": "content is required"}
        if len(content) > MEMORY_CONTENT_MAX_LENGTH:
            return {"ok": False, "error": "content is too long"}

        memory_type = str(args.get("type") or "feedback")
        topic = str(args.get("topic") or "").strip() or None
        reason = str(args.get("reason") or "").strip()
        if record_type == "skill_comment":
            memory_id = self._service.add_skill_comment(
                type=memory_type,
                content=content,
                source_session=context.session_id,
                user_id=context.user_id,
                skill_name=owner,
                topic=topic,
                write_reason=reason,
            )
        elif action == "replace":
            memory_id = self._service.replace_memory(
                target_memory_id=int(target),
                type=memory_type,
                content=content,
                source_session=context.session_id,
                user_id=context.user_id,
                scope=scope,
                owner=owner,
                topic=topic,
                write_reason=reason,
            )
        else:
            memory_id = self._service.add_memory(
                type=memory_type,
                content=content,
                source_session=context.session_id,
                user_id=context.user_id,
                scope=scope,
                owner=owner,
                topic=topic,
                write_reason=reason,
            )
        return {"ok": True, "action": action, "memory_id": memory_id}

    def _validate_scope(
        self,
        *,
        record_type: str,
        scope: str,
        owner: str,
        context: MemoryManagerContext,
    ) -> None:
        if record_type == "skill_comment":
            if scope != "skill_comment" or owner not in context.skill_names:
                raise ValueError("skill_comment requires current skill context")
            return
        if scope == "user":
            if context.user_id is None:
                if owner:
                    raise ValueError("anonymous user memory owner must be empty")
            elif owner != context.user_id:
                raise ValueError("user memory owner must be current user")
            return
        if scope == "biz_role":
            if not context.biz_role_owner or owner != context.biz_role_owner:
                raise ValueError("biz_role memory owner must be current BizRole")
            return
        raise ValueError(f"unsupported memory scope: {scope}")


def _context_payload(context: MemoryManagerContext) -> dict[str, Any]:
    return {
        "session_id": context.session_id,
        "user_id": context.user_id,
        "biz_role_owner": context.biz_role_owner,
        "skill_names": list(context.skill_names),
        "messages": [memory_message(message) for message in context.messages],
    }


def _decode_tool_call(tool_call: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    function = tool_call.get("function") or {}
    name = str(function.get("name") or "")
    raw_args = function.get("arguments") or "{}"
    try:
        args = json.loads(raw_args)
    except json.JSONDecodeError:
        args = {}
    return name, args if isinstance(args, dict) else {}


def _tool_message(tool_call: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "role": "tool",
        "tool_call_id": tool_call.get("id") or "",
        "content": json.dumps(payload, ensure_ascii=False),
    }


_SYSTEM_PROMPT = """\
导入前历史和混合压缩摘要可辅助理解项目背景。个人偏好、身份、凭据或共享习惯，只有当前用户明确提供证据时才可沉淀为长期记忆。
你是 blade-agent 的 Memory Manager Agent。

你只能通过工具管理记忆：
- search_memory：需要替换、补充或判断冲突时先搜索旧记录。
- write_memory：新增、替换或补充记忆。
- finish：没有值得写入的内容，或写入完成后结束。

写入原则：
- 用户个人偏好、沟通习惯、个人工作方式写 user memory。
- 当前 BizRole 下所有用户都应遵守的流程、规范、判断标准写 biz_role memory。
- 对某个 skill 的使用方式、输出结构、注意事项的纠正或改进写 Skill Comment。
- 普通寒暄、临时任务状态、单次客户事实、不稳定推测都不要写。
- 不确定时调用 finish。
- 作用域判断优先看用户原话，不要因为上下文里有 biz_role_owner 就默认写 biz_role。
- 第一人称偏好或纠正，例如“我喜欢”“我习惯”“纠正一下”，默认写 user memory。
- 只有明确提到“某个角色中”“这个角色都要”“团队/所有人/共享规则/规范”等，才写 biz_role memory。
- 如果用户纠正的是上一条 user memory，即使当前 Session 有 BizRole，也必须替换 user memory。
- 写入 memory 前必须先 search_memory 搜同 scope + owner 下的旧记录。
- 如果用户纠正、反转或更新了同一主题的旧记忆，必须使用 replace，并把旧记录的 memory_id 作为 target_memory_id。
- search_memory 的 query 应该使用宽泛主题词，例如“PRD”“PR review”，不要只搜索完整新句子。
"""
