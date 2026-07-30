"""Runtime model configuration helpers for Engine."""

from __future__ import annotations

import threading
from collections.abc import Sequence
from dataclasses import replace
from typing import Any

from ._engine_compaction import build_compactor_factory
from .llm import EngineConfig, RuntimeLLMClient
from .llm.model_capabilities import (
    ExtractedModels,
    clear_model_text_only_override,
)


class EngineModelConfigMixin:
    def _initialize_model_config(self, config: EngineConfig) -> Any:
        profile = config.create_profile()
        self._profile = profile
        self._model_config_lock = threading.RLock()
        self._model_configs = {profile.model: config}
        self._model_profiles = {profile.model: profile}
        self._discovered_model_profiles: dict[str, Any] = {}
        # 服务级默认，供目录之外的未知模型回退。server 会把默认模型的
        # 目录结论合进 supports_vision（见 server/deps.py），合并前的服务级
        # 默认由 vision_baseline 保留；嵌入方直接构造 Engine 时未设该字段，
        # 沿用其显式传入的 supports_vision
        self._env_supports_vision = self._vision_baseline_of(config, profile)
        return profile

    @staticmethod
    def _vision_baseline_of(config: EngineConfig, profile: Any) -> bool:
        if config.vision_baseline is not None:
            return config.vision_baseline
        return bool(profile.supports_vision)

    def _build_runtime_llm(self) -> RuntimeLLMClient:
        return RuntimeLLMClient(lambda: self._profile, self.resolve_model_profile)

    def resolve_model_profile(self, model: str | None) -> Any:
        """Return a provider snapshot for the selected model."""
        requested = (model or "").strip()
        with self._model_config_lock:
            configured = self._model_profiles.get(requested)
            if configured is not None:
                return configured
            discovered = self._discovered_model_profiles.get(requested)
            if discovered is not None:
                return discovered
            if requested:
                return replace(
                    self._profile,
                    model=requested,
                    backend="",
                    supports_vision=self._env_supports_vision,
                    model_capabilities_resolved=False,
                )
            return self._profile

    def apply_discovered_model_capabilities(self, models: ExtractedModels) -> None:
        """Replace routable profiles derived from the current service catalog."""
        with self._model_config_lock:
            default_profile = self._profile
            positive_transitions = [
                (profile.api_base, model)
                for model, profile in self._model_profiles.items()
                if model in models.ids
                and models.supports_image(model)
                and (
                    not profile.model_capabilities_resolved
                    or not profile.supports_vision
                )
            ]
            positive_transitions.extend(
                (self._profile.api_base, model)
                for model in models.ids
                if model not in self._model_profiles
                and models.supports_image(model)
                and (
                    (previous := self._discovered_model_profiles.get(model)) is None
                    or not previous.model_capabilities_resolved
                    or not previous.supports_vision
                )
            )
            refreshed_profiles = {
                model: replace(
                    profile,
                    context_window=models.context_window(model) or 0,
                    context_window_source=(
                        "discovered" if models.context_window(model) is not None else ""
                    ),
                    supports_vision=models.supports_image(model),
                    model_capabilities_resolved=True,
                )
                for model, profile in self._model_profiles.items()
                if model in models.ids
            }
            # 已从有效目录消失的模型不能继续带着过期的能力结论：
            # supports_vision 一并回到环境级默认，否则旧的 text-only 结论
            # 会在策略第一步继续按配置拒绝，远端探测永无机会
            stale_profiles = {
                model: replace(
                    profile,
                    supports_vision=self._env_supports_vision,
                    model_capabilities_resolved=False,
                )
                for model, profile in self._model_profiles.items()
                if model not in models.ids and profile.model_capabilities_resolved
            }
            self._model_profiles.update(stale_profiles)
            self._model_profiles.update(refreshed_profiles)
            self._profile = self._model_profiles.get(default_profile.model, default_profile)
            self._discovered_model_profiles = {
                model: replace(
                    self._profile,
                    model=model,
                    context_window=models.context_window(model) or 0,
                    context_window_source=(
                        "discovered" if models.context_window(model) is not None else ""
                    ),
                    supports_vision=models.supports_image(model),
                    model_capabilities_resolved=True,
                )
                for model in models.ids
                if model not in self._model_profiles
            }
            for api_base, model in positive_transitions:
                clear_model_text_only_override(api_base, model)

    def resolve_model_config(self, model: str | None) -> EngineConfig:
        """Return the provider credentials configured for a model."""
        with self._model_config_lock:
            return self._model_configs.get((model or "").strip(), self._config)

    def configured_model_profiles(self) -> tuple[Any, ...]:
        with self._model_config_lock:
            return tuple(self._model_profiles.values())

    def apply_model_configs(
        self,
        configs: Sequence[EngineConfig],
        *,
        default_model: str,
    ) -> None:
        """Atomically apply all model/provider profiles and the platform default."""
        if not configs:
            raise ValueError("at least one model config is required")
        profiles = [config.create_profile() for config in configs]
        profiles_by_model = {profile.model: profile for profile in profiles}
        if len(profiles_by_model) != len(profiles):
            raise ValueError("model ids must be unique")
        configs_by_model = {config.model: config for config in configs}
        if default_model not in profiles_by_model:
            raise ValueError("default model config is missing")
        config = configs_by_model[default_model]
        profile = profiles_by_model[default_model]
        plan_progress_profile = config.fast_profile()
        with self._model_config_lock:
            self._config = config
            self._profile = profile
            self._model_configs = configs_by_model
            self._model_profiles = profiles_by_model
            self._discovered_model_profiles = {}
            # 运行期换配置（管理员保存 / 嵌入方 apply）后基线同步刷新，
            # 不能永远停留在构造时的值
            self._env_supports_vision = self._vision_baseline_of(config, profile)
            self._session_manager.set_default_model(profile.model)
            self._chat_orchestrator.apply_model_config(
                profile=profile,
                plan_progress_profile=plan_progress_profile,
                compactor_factory=build_compactor_factory(
                    session_manager=self._session_manager,
                    llm=self._llm,
                    profile=profile,
                    compaction_ratio=config.compaction_ratio,
                    event_handler=self._event_handler,
                    profile_resolver=self.resolve_model_profile,
                ),
            )
    def apply_model_config(self, config: EngineConfig) -> None:
        """Apply one validated model configuration without rebuilding the Engine."""
        self.apply_model_configs((config,), default_model=config.model)
