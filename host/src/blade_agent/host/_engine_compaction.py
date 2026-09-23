from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol

from .eval_headers import build_eval_headers
from .llm import LLMProfile
from .llm.model_capabilities import is_known_text_only_model
from .sessions import SessionInfo, SessionManager
from .sessions.compaction import (
    CompactionConfig,
    Compactor,
    RoughMessageTokenCounter,
    TokenizerMessageTokenCounter,
)
from .sessions.compaction.archive import Archiver
from .sessions.compaction.summarizer import Summarizer
from .tokenize.client import TokenizerClient, TokenizerClientConfig

logger = logging.getLogger(__name__)

_DEFAULT_COMPACTION_CONTEXT_WINDOW = 128_000
_TOKENIZER_INIT_FAILURE_MODELS: set[str] = set()


def cleanup_orphan_archive_tmp_dirs(sessions_root: Path) -> None:
    patterns = ("*/workspace/.agent/artifacts/.tmp-*", "*/archive/.tmp-*")
    for pattern in patterns:
        for path in sessions_root.glob(pattern):
            try:
                shutil.rmtree(path)
            except FileNotFoundError:
                logger.debug("archive 临时目录已不存在，跳过清理: %s", path)
            except PermissionError:
                logger.warning("archive 临时目录无权限删除，跳过清理: %s", path, exc_info=True)
            except Exception:
                logger.warning("archive 临时目录清理失败，跳过: %s", path, exc_info=True)


def resolve_compaction_ratio(
    run_override: float | None,
    session_info: SessionInfo | None,
    global_ratio: float,
) -> float:
    if run_override is not None:
        return run_override
    session_ratio = getattr(session_info, "compaction_ratio", None)
    if session_ratio is not None:
        return session_ratio
    return global_ratio


def build_compactor_factory(
    *,
    session_manager: SessionManager,
    llm: LLMClientProtocol,
    profile: LLMProfile,
    compaction_ratio: float,
    event_handler: EventHandler | None,
    profile_resolver: Any | None = None,
) -> Any:
    default_llm = llm
    tokenizer_cache: dict[tuple[str, bool | None], TokenizerClient] = {}

    def _build_compactor(
        session_id: str,
        *,
        history_store: Any | None = None,
        context_builder: Any | None = None,
        llm: LLMClientProtocol | None = None,
        compaction_ratio_override: float | None = None,
    ) -> Compactor:
        effective_llm = llm or default_llm
        resolved_history_store = history_store or session_manager.history_store(session_id)
        session_index = getattr(session_manager, "index", None)
        session_info = session_index.get(session_id) if session_index is not None else None
        effective_compaction_ratio = resolve_compaction_ratio(
            compaction_ratio_override,
            session_info,
            compaction_ratio,
        )
        session_config = session_manager.get_session_config(session_id)
        model = session_config.model or profile.model
        effective_profile = (
            profile_resolver(model) if callable(profile_resolver) else profile
        )
        # 会话没写开关时用平台默认 profile 的开关 —— 与主聊天同一条回退
        # （chat_llm_config 的 default_enable_thinking 就是它，两者取的是同一个
        # profile 快照）。压缩不自己决定要不要思考：它曾经硬编码关闭，于是在
        # "主聊天正常"的会话上发 reasoning_effort=none 被上游确定性 400（#2695）。
        # 档位仍按压缩目标模型来（主聊天没写单轮档位时也是这么取的），不跨模型混用。
        enable_thinking = (
            session_config.enable_thinking
            if session_config.enable_thinking is not None
            else profile.enable_thinking
        )
        supports_vision = effective_profile.supports_vision and not is_known_text_only_model(
            effective_profile.model
        )
        rough_counter = RoughMessageTokenCounter(
            supports_vision=supports_vision,
            reason="exact token count unavailable",
        )
        compaction_window = _resolve_compaction_context_window(
            effective_profile,
            model=model,
        )
        config = CompactionConfig(
            ratio=effective_compaction_ratio,
            context_window=compaction_window,
            supports_vision=supports_vision,
        )
        tokenizer_failure_key = model.lower()
        if (
            TokenizerClient.supports_model(model)
            and tokenizer_failure_key not in _TOKENIZER_INIT_FAILURE_MODELS
        ):
            try:
                llm_config = LLMRequestConfig(
                    model=model,
                    enable_thinking=enable_thinking,
                    context_window=compaction_window,
                )
                prepare_history = getattr(effective_llm, "prepare_history", None)
                tokenizer_key = (model, enable_thinking)
                tokenizer = tokenizer_cache.get(tokenizer_key)
                if tokenizer is None:
                    tokenizer = TokenizerClient(
                        TokenizerClientConfig(
                            model=model,
                            add_generation_prompt=True,
                            enable_thinking=enable_thinking,
                        )
                    )
                    tokenizer_cache[tokenizer_key] = tokenizer
                token_counter = TokenizerMessageTokenCounter(
                    tokenizer=tokenizer,
                    fallback=rough_counter,
                    model=model,
                    enable_thinking=enable_thinking,
                    prepare_messages=(
                        (lambda messages: prepare_history(messages, config=llm_config))
                        if callable(prepare_history)
                        else None
                    ),
                    count_tool_call_reasoning="deepseek" in model.lower(),
                )
            except Exception:
                logger.warning(
                    "精确 tokenizer 初始化失败，compaction 将使用粗略 token 估算: model=%s",
                    model,
                    exc_info=True,
                )
                _TOKENIZER_INIT_FAILURE_MODELS.add(tokenizer_failure_key)
                token_counter = rough_counter
        else:
            token_counter = rough_counter
        artifacts_root = session_manager.artifacts_dir(session_id)
        display_path_resolver = getattr(
            session_manager, "artifacts_display_path", None
        )
        artifacts_display_root = (
            display_path_resolver(session_id)
            if callable(display_path_resolver)
            else artifacts_root
        )
        return Compactor(
            history_store=resolved_history_store,
            context_builder=context_builder or session_manager.context_builder(session_id),
            archiver=Archiver(
                session_manager.session_dir(session_id),
                artifacts_root=artifacts_root,
                display_root=artifacts_display_root,
            ),
            summarizer=Summarizer(
                effective_llm,
                llm_config=LLMRequestConfig(
                    model=model,
                    # 不再硬编码 False：思考开关用上面解析好的会话级值（压缩曾经自己
                    # 关思考，在只认档位值的方言上落成 reasoning_effort=none，被上游
                    # 确定性 400，#2695）。档位不在这里写，由客户端解析出的目标 profile
                    # 继承；上面的 token 计数器用的是同一个 enable_thinking。
                    enable_thinking=enable_thinking,
                    context_window=compaction_window,
                    extra_headers=build_eval_headers(session_id, call_role="compaction") or None,
                ),
            ),
            config=config,
            event_handler=event_handler,
            token_counter=token_counter,
        )

    return _build_compactor


def _resolve_compaction_context_window(profile: LLMProfile, *, model: str) -> int:
    if profile.context_window > 0 and profile.context_window_source == "configured":
        return profile.context_window

    if model == profile.model and profile.context_window > 0:
        return profile.context_window

    try:
        from .llm.model_capabilities import fetch_model_capabilities

        models = fetch_model_capabilities(
            base_url=profile.api_base,
            api_key=profile.api_key,
            timeout=3,
        )
    except Exception:
        logger.debug("compaction context window discovery failed", exc_info=True)
        models = None

    if models is not None:
        context_window = models.context_window(model)
        if context_window is not None:
            return context_window

    if profile.context_window > 0:
        return profile.context_window
    return _DEFAULT_COMPACTION_CONTEXT_WINDOW
