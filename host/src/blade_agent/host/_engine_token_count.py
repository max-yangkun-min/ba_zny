"""Token counting helpers for Engine."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .orchestrator.chat import _build_mode_tool_registry
from .orchestrator.prompt import DEFAULT_BASE_PROMPT
from .paths import to_display_cwd
from .sessions import TEMPLATES, TemplateId
from .sessions.templates import DEFAULT_TEMPLATE, SKILL_EDITOR_TEMPLATE
from .solutions import resolve_for_db
from .tokenize.client import TokenizerClient, TokenizerClientConfig


class EngineTokenCountMixin:
    def _build_tokenizer_client(
        self,
        *,
        model: str | None = None,
        add_generation_prompt: bool = True,
        enable_thinking: bool | None = None,
    ) -> TokenizerClient:
        return TokenizerClient(
            TokenizerClientConfig(
                model=model or self.model,
                add_generation_prompt=add_generation_prompt,
                enable_thinking=enable_thinking,
            )
        )

    def warmup_tokenizer_assets(self, *, model: str | None = None) -> dict[str, str]:
        """Eagerly initialize tokenizer assets (download if missing)."""
        client = self._build_tokenizer_client(model=model)
        return {"model": client.model_dir}

    def tokenize_prompt(
        self,
        prompt: str,
        *,
        model: str | None = None,
    ) -> dict[str, Any]:
        """对已渲染完成的 prompt 文本直接做 token 计数。"""
        client = self._build_tokenizer_client(model=model)
        return {
            "model": client.model_dir,
            "prompt_tokens": client.count_tokens_from_prompt(prompt),
            "prompt": prompt,
        }

    def tokenize_messages(
        self,
        messages: list[dict[str, Any]],
        *,
        model: str | None = None,
        add_generation_prompt: bool = True,
        enable_thinking: bool | None = None,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """先按 chat_template 渲染 messages，再统计渲染后 prompt 的 token 数。"""
        client = self._build_tokenizer_client(
            model=model,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
        )
        prompt = client.build_prompt_from_messages(
            messages,
            tools=tools,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
        )
        return {
            "model": client.model_dir,
            "prompt_tokens": client.count_tokens_from_prompt(prompt),
            "prompt": prompt,
        }

    def tokenize_messages_detail(
        self,
        messages: list[dict[str, Any]],
        *,
        model: str | None = None,
        add_generation_prompt: bool = True,
        enable_thinking: bool | None = None,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """渲染 messages 并返回分类 token 统计（system / user / tools）。"""
        client = self._build_tokenizer_client(
            model=model,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
        )
        result = client.count_tokens_from_messages_detail(
            messages,
            tools=tools,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
        )
        return {
            "model": client.model_dir,
            "prompt": result["prompt"],
            "prompt_tokens": result["prompt_tokens"],
        }

    def get_session_system_prompt_tokens(self, session_id: str) -> dict[str, Any]:
        """兼容入口：当前与 system context 统计逻辑保持一致。"""
        return self.get_session_system_context_tokens(session_id)

    def _build_session_prompt_context(self, session_id: str) -> tuple[str, str, bool | None]:
        """构造会话级 system_prompt 与相关模型配置。

        返回值依次为：
        1) 渲染后的 system_prompt
        2) 该会话生效的模型名
        3) enable_thinking 开关
        """
        session_info = self.get_session(session_id)
        if session_info is None:
            raise ValueError(f"Session '{session_id}' not found")

        resolved = resolve_for_db(
            solution_id=getattr(session_info, "solution_id", None),
            template_id=getattr(session_info, "template_id", None),
        )
        template = None
        solution = None
        if resolved.kind == "solution":
            if resolved.id == TemplateId.DEFAULT.value:
                template = DEFAULT_TEMPLATE
            else:
                solution = self._solution_registry.get(resolved.id)
        else:
            if resolved.id == TemplateId.DEFAULT.value:
                template = DEFAULT_TEMPLATE
            elif resolved.id == TemplateId.SKILL_EDITOR.value:
                template = SKILL_EDITOR_TEMPLATE
            else:
                template = TEMPLATES[TemplateId(resolved.id)]

        mode_id = self._session_manager.get_mode(session_id)
        mode = self._session_manager.mode_manager.get_spec(mode_id)
        session_dir = self._session_manager.user_workspace(session_id)
        session_skills = self._skill_registry.get_session_skills(session_dir)
        prompt = self._prompt_builder.build_prompt(
            template=template,
            solution=solution,
            biz_role_id=getattr(session_info, "biz_role_id", None),
            session_id=session_id,
            user_id=getattr(session_info, "user_id", None),
            mode=mode,
            base_prompt=DEFAULT_BASE_PROMPT,
            tools=self._tool_registry.list_tools(),
            skills=session_skills,
            cwd=to_display_cwd(
                session_dir,
                sandbox_enabled=self._config.sandbox_enabled,
            ),
            user_workspace=Path(session_dir),
            sandbox_enabled=self._config.sandbox_enabled,
            compaction_enabled=self._config.compaction_ratio > 0,
        )
        session_config = self._session_manager.get_session_config(session_id)
        return (
            prompt.system_prompt,
            session_config.model or self.model,
            session_config.enable_thinking,
        )

    def get_session_system_context_tokens(self, session_id: str) -> dict[str, Any]:
        """估算 system_prompt 自身 token 开销，使用 client 的差分计数机制。"""
        system_prompt, model_name, enable_thinking = self._build_session_prompt_context(session_id)
        fake_user = {"role": "user", "content": "__token_estimation_probe__"}
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            fake_user,
        ]
        client = self._build_tokenizer_client(
            model=model_name,
            add_generation_prompt=False,
            enable_thinking=enable_thinking,
        )
        system_tokens = client.estimate_system_tokens(
            messages,
            add_generation_prompt=False,
            enable_thinking=enable_thinking,
        )
        return {
            "session_id": session_id,
            "model": client.model_dir,
            "system_prompt": system_prompt,
            "system_prompt_tokens": system_tokens,
        }

    def _build_effective_tools_schema(self, session_id: str) -> list[dict[str, Any]]:
        """按真实聊天路径构造 tools schema（严格对齐 mode/template 过滤结果）。"""
        session_info = self.get_session(session_id)
        if session_info is None:
            raise ValueError(f"Session '{session_id}' not found")
        resolved = resolve_for_db(
            solution_id=getattr(session_info, "solution_id", None),
            template_id=getattr(session_info, "template_id", None),
        )
        resolved_kind = resolved.kind
        resolved_id = resolved.id

        extra_tools: frozenset[str] = frozenset()
        skill_tools_enabled = True
        if resolved_kind == "solution":
            if self._solution_registry is None:
                if resolved_id == TemplateId.SKILL_EDITOR.value:
                    extra_tools = SKILL_EDITOR_TEMPLATE.extra_tools
            else:
                solution = self._solution_registry.get(resolved_id)
                skill_tools_enabled = solution.skill_tools_enabled
                if solution.id == TemplateId.SKILL_EDITOR.value:
                    extra_tools = SKILL_EDITOR_TEMPLATE.extra_tools
        else:
            if resolved_id == TemplateId.DEFAULT.value:
                template = DEFAULT_TEMPLATE
            elif resolved_id == TemplateId.SKILL_EDITOR.value:
                template = SKILL_EDITOR_TEMPLATE
            else:
                template = TEMPLATES[TemplateId(resolved_id)]
            extra_tools = template.extra_tools

        mode_id = self._session_manager.get_mode(session_id)
        mode = self._session_manager.mode_manager.get_spec(mode_id)
        mode_registry = _build_mode_tool_registry(
            self._tool_registry,
            mode.tool_filter,
            extra_tools,
            skill_tools_enabled=skill_tools_enabled,
        )
        return mode_registry.to_llm_schema()

    def estimate_session_tools_tokens(self, session_id: str) -> dict[str, Any]:
        """估算 tools schema 对 prompt 的额外 token 开销，使用 client 的差分计数机制。"""
        _, model_name, enable_thinking = self._build_session_prompt_context(session_id)
        tools_schema = self._build_effective_tools_schema(session_id)
        client = self._build_tokenizer_client(
            model=model_name,
            add_generation_prompt=False,
            enable_thinking=enable_thinking,
        )
        tools_tokens = client.estimate_tools_tokens(
            tools=tools_schema,
            add_generation_prompt=False,
            enable_thinking=enable_thinking,
        )
        return {
            "session_id": session_id,
            "model": client.model_dir,
            "tools_tokens_estimate": tools_tokens,
        }
