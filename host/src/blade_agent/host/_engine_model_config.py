"""Runtime model configuration helpers for Engine."""

from __future__ import annotations

import threading
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import Any

from ._engine_compaction import build_compactor_factory
from .llm import EngineConfig, RuntimeLLMClient
from .llm.config import detect_backend
from .llm.model_capabilities import (
    ExtractedModels,
    clear_model_text_only_override,
    fetch_model_capabilities,
)


# 只属于某一个模型、绝不能被其他模型继承的请求参数。
# 服务地址、凭据、超时等是服务级的，可以共享。
_MODEL_SCOPED_FIELDS: dict[str, Any] = {
    "dialect": "auto",
    "reasoning_level": "",
    "reasoning_effort_map": {},
    "supports_developer_role": None,
    "supports_reasoning_effort": None,
    "max_tokens": None,
    "max_tokens_field": "auto",
    "temperature": None,
    "top_p": None,
    "send_tool_choice": None,
    "tool_choice": "omit",
    "extra_body": {},
}


def _runtime_profile(profile: Any) -> Any:
    """Add runtime-only backend and context metadata to a profile."""
    updates: dict[str, Any] = {}
    if not profile.backend:
        backend = detect_backend(profile.api_base, profile.api_key)
        if backend:
            updates["backend"] = backend
    if profile.context_window <= 0:
        try:
            capabilities = fetch_model_capabilities(
                base_url=profile.api_base, api_key=profile.api_key, timeout=3
            )
            context_window = (
                capabilities.context_window(profile.model) if capabilities else None
            )
            if context_window:
                updates["context_window"] = context_window
                updates["context_window_source"] = "discovered"
        except Exception:
            pass
    return replace(profile, **updates) if updates else profile


def _service_baseline(profile: Any, service_config: EngineConfig | None) -> Any:
    """Strip one model's own parameters, keeping only service-level settings.

    A model that has no configuration of its own must not inherit the default
    model's dialect or request body: a gateway commonly serves several model
    families, and borrowing GLM's dialect for DeepSeek guarantees a bad request.
    """
    if service_config is not None:
        return replace(
            service_config.create_profile(probe_service=False),
            backend=profile.backend,
        )
    return replace(profile, **_MODEL_SCOPED_FIELDS)


class EngineModelConfigMixin:
    def _initialize_model_config(self, config: EngineConfig) -> Any:
        # `auto` is a runtime selector rather than a provider model ID; resolve
        # it once while initializing the engine. Other profiles stay offline.
        profile = (
            config.create_profile(probe_service=True)
            if config.model.strip().lower() == "auto"
            else config.create_profile()
        )
        profile = _runtime_profile(profile)
        route_id = profile.config_id or profile.model
        self._profile = profile
        self._model_config_lock = threading.RLock()
        self._model_configs = {route_id: config}
        self._model_profiles = {route_id: profile}
        self._discovered_model_profiles: dict[str, Any] = {}
        self._provider_baseline_profiles: dict[str, Any] = {}
        self._provider_baseline_configs: dict[str, EngineConfig] = {}
        # 服务级默认，供目录之外的未知模型回退。server 会把默认模型的
        # 目录结论合进 supports_vision（见 server/deps.py），合并前的服务级
        # 默认由 vision_baseline 保留；嵌入方直接构造 Engine 时未设该字段，
        # 沿用其显式传入的 supports_vision
        self._env_supports_vision = self._vision_baseline_of(config, profile)
        self._service_profile = replace(
            _service_baseline(profile, None),
            supports_vision=self._env_supports_vision,
            model_capabilities_resolved=False,
        )
        return profile

    @staticmethod
    def _vision_baseline_of(config: EngineConfig, profile: Any) -> bool:
        if config.vision_baseline is not None:
            return config.vision_baseline
        return bool(profile.supports_vision)

    def _build_runtime_llm(self) -> RuntimeLLMClient:
        return RuntimeLLMClient(
            lambda: self._profile,
            self.resolve_model_profile,
        )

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
            if requested and "::" in requested:
                provider_id, wire_model = requested.split("::", 1)
                baseline = self._provider_baseline_profiles.get(provider_id)
                if baseline is not None and wire_model:
                    # 带 Provider 前缀但引擎尚未应用 profile 的路由（目录刚出现
                    # 的模型）：按其 Provider 连接基线现场构造，不能把整串路由
                    # ID 当模型名发给默认服务。
                    return replace(
                        baseline, model=wire_model, config_id=requested, backend=""
                    )
            if requested:
                # 没有单独配置的模型只继承服务级设置，不继承默认模型的方言与参数。
                return replace(
                    self._service_profile,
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
            configured_model_ids = set(self._model_profiles)

            def capability_key(route_id: str, profile: Any) -> str | None:
                # Server catalogs use the Provider-qualified route id, while
                # standalone Engine callers still pass wire model ids.
                if route_id in models.ids:
                    return route_id
                if profile.model in models.ids:
                    return profile.model
                return None

            def build_discovered_profile(route_id: str) -> Any:
                base = self._service_profile
                wire_model = route_id
                if "::" in route_id:
                    provider_id, candidate = route_id.split("::", 1)
                    provider_base = self._provider_baseline_profiles.get(provider_id)
                    if provider_base is not None and candidate:
                        base = provider_base
                        wire_model = candidate
                return replace(
                    base,
                    model=wire_model,
                    config_id=route_id,
                    backend="",
                    context_window=models.context_window(route_id) or 0,
                    context_window_source=(
                        "discovered"
                        if models.context_window(route_id) is not None
                        else ""
                    ),
                    supports_vision=models.supports_image(route_id),
                    model_capabilities_resolved=True,
                )

            discovered_profiles = {
                route_id: build_discovered_profile(route_id)
                for route_id in models.ids
                if route_id not in configured_model_ids
            }

            positive_transitions = [
                (profile.api_base, profile.model)
                for route_id, profile in self._model_profiles.items()
                if (key := capability_key(route_id, profile)) is not None
                and models.supports_image(key)
                and (
                    not profile.model_capabilities_resolved
                    or not profile.supports_vision
                )
            ]
            positive_transitions.extend(
                (profile.api_base, profile.model)
                for route_id, profile in discovered_profiles.items()
                if models.supports_image(route_id)
                and (
                    (previous := self._discovered_model_profiles.get(route_id)) is None
                    or not previous.model_capabilities_resolved
                    or not previous.supports_vision
                )
            )
            refreshed_profiles = {
                route_id: replace(
                    profile,
                    context_window=models.context_window(key) or 0,
                    context_window_source=(
                        "discovered"
                        if models.context_window(key) is not None
                        else ""
                    ),
                    supports_vision=models.supports_image(key),
                    model_capabilities_resolved=True,
                )
                for route_id, profile in self._model_profiles.items()
                if (key := capability_key(route_id, profile)) is not None
            }
            # 已从有效目录消失的模型不能继续带着过期的能力结论：
            # supports_vision 一并回到环境级默认，否则旧的 text-only 结论
            # 会在策略第一步继续按配置拒绝，远端探测永无机会
            stale_profiles = {
                route_id: replace(
                    profile,
                    supports_vision=self._env_supports_vision,
                    model_capabilities_resolved=False,
                )
                for route_id, profile in self._model_profiles.items()
                if capability_key(route_id, profile) is None
                and profile.model_capabilities_resolved
            }
            self._model_profiles.update(stale_profiles)
            self._model_profiles.update(refreshed_profiles)
            default_route_id = default_profile.config_id or default_profile.model
            self._profile = self._model_profiles.get(default_route_id, default_profile)
            self._discovered_model_profiles = discovered_profiles
            for api_base, model in positive_transitions:
                clear_model_text_only_override(api_base, model)

    def resolve_model_config(self, model: str | None) -> EngineConfig:
        """Return the provider credentials configured for a model."""
        requested = (model or "").strip()
        with self._model_config_lock:
            configured = self._model_configs.get(requested)
            if configured is not None:
                return configured
            if requested and "::" in requested:
                provider_id, wire_model = requested.split("::", 1)
                baseline = self._provider_baseline_configs.get(provider_id)
                if baseline is not None and wire_model:
                    return baseline.model_copy(
                        update={
                            "model": wire_model,
                            "model_config_id": requested,
                        }
                    )
            return self._config

    def configured_model_profiles(self) -> tuple[Any, ...]:
        with self._model_config_lock:
            return tuple(self._model_profiles.values())

    def apply_model_configs(
        self,
        configs: Sequence[EngineConfig],
        *,
        default_model: str,
        service_config: EngineConfig | None = None,
        provider_baselines: Mapping[str, EngineConfig] | None = None,
    ) -> None:
        """Atomically apply all model/provider profiles and the platform default.

        ``service_config`` carries the service-level settings without any single
        model's overrides; models discovered later inherit from it.
        """
        if not configs:
            raise ValueError("at least one model config is required")
        # 配置应用只构造本地 profile，不触发真实服务探测；探测由管理员
        # ModelProbeRunner 或显式健康检查负责。
        profiles = []
        for item in configs:
            route_id = item.model_config_id or item.model
            if route_id == default_model and item.model.strip().lower() == "auto":
                profile = item.create_profile(probe_service=True)
            else:
                profile = item.create_profile()
            profiles.append(_runtime_profile(profile))
        profiles_by_route = {
            profile.config_id or profile.model: profile for profile in profiles
        }
        if len(profiles_by_route) != len(profiles):
            raise ValueError("model config ids must be unique")
        configs_by_route = {
            config.model_config_id or config.model: config for config in configs
        }
        if default_model not in profiles_by_route:
            raise ValueError("default model config is missing")
        config = configs_by_route[default_model]
        profile = profiles_by_route[default_model]
        plan_progress_profile = (
            _runtime_profile(
                config.fast_profile(
                    probe_service=(
                        config.model.strip().lower() == "auto"
                        or config.fast_model.strip().lower() == "auto"
                    )
                )
            )
            if config.fast_model
            else profile
        )
        with self._model_config_lock:
            self._config = config
            self._profile = profile
            # Shared with runner queries so both loops use the same tracker model.
            self._plan_progress_profile = plan_progress_profile
            # 运行期换配置（管理员保存 / 嵌入方 apply）后基线同步刷新，
            # 不能永远停留在构造时的值。
            self._env_supports_vision = self._vision_baseline_of(config, profile)
            self._service_profile = replace(
                _service_baseline(profile, service_config),
                supports_vision=self._env_supports_vision,
                model_capabilities_resolved=False,
            )
            self._model_configs = configs_by_route
            self._model_profiles = profiles_by_route
            self._discovered_model_profiles = {}
            self._provider_baseline_profiles = {
                provider_id: baseline.create_profile(probe_service=False)
                for provider_id, baseline in (provider_baselines or {}).items()
            }
            self._provider_baseline_configs = dict(provider_baselines or {})
            self._session_manager.set_default_model(default_model)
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
        self.apply_model_configs(
            (config,), default_model=config.model_config_id or config.model
        )
