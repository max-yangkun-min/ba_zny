"""Prompt contribution registry with deterministic ordering."""

from __future__ import annotations

from typing import Literal

from blade_agent.host.prompting.types import (
    INJECTION_POLICIES,
    UPDATE_FORMATS,
    ContextContribution,
    DEFAULT_LOAD_TIMEOUT_SECONDS,
    ContextLoader,
    ContextRenderer,
    InjectionPolicy,
    SystemRenderer,
    SystemSection,
    UpdateFormat,
)


def _validate_order(order: int) -> None:
    if isinstance(order, bool) or not isinstance(order, int):
        raise TypeError("prompt contribution order must be a finite integer")


def _validate_choice(name: str, field: str, value: str, allowed: tuple[str, ...]) -> None:
    if value not in allowed:
        raise ValueError(
            f"User Context {name} {field} must be one of {allowed}, got {value!r}"
        )


class PromptRegistry:
    """Collect System Sections and User Context contributors before freezing."""

    def __init__(self) -> None:
        self._sections: dict[str, SystemSection] = {}
        self._contexts: dict[str, ContextContribution] = {}
        self._frozen = False

    @property
    def frozen(self) -> bool:
        return self._frozen

    def section(
        self, *, name: str, order: int, render: SystemRenderer
    ) -> SystemSection:
        self._ensure_mutable()
        _validate_order(order)
        if name in self._sections:
            raise ValueError(f"duplicate System Section name: {name}")
        section = SystemSection(name=name, order=order, render=render)
        self._sections[name] = section
        return section

    def context(
        self,
        *,
        name: str,
        order: int,
        render: ContextRenderer | None = None,
        load: ContextLoader | None = None,
        update_format: UpdateFormat = "snapshot",
        injection_policy: InjectionPolicy = "refresh",
        failure_policy: Literal["fail", "degrade"] = "degrade",
        timeout_seconds: float | None = DEFAULT_LOAD_TIMEOUT_SECONDS,
    ) -> ContextContribution:
        self._ensure_mutable()
        _validate_order(order)
        _validate_choice(name, "update_format", update_format, UPDATE_FORMATS)
        _validate_choice(name, "injection_policy", injection_policy, INJECTION_POLICIES)
        if (render is None) == (load is None):
            raise ValueError(
                f"User Context {name} must register exactly one of render or load"
            )
        if name in self._contexts:
            raise ValueError(f"duplicate User Context name: {name}")
        contribution = ContextContribution(
            name=name,
            order=order,
            render=render,
            load=load,
            update_format=update_format,
            injection_policy=injection_policy,
            failure_policy=failure_policy,
            timeout_seconds=timeout_seconds,
        )
        self._contexts[name] = contribution
        return contribution

    def freeze(self) -> PromptRegistry:
        self._frozen = True
        return self

    def sections(self) -> tuple[SystemSection, ...]:
        return tuple(sorted(self._sections.values(), key=lambda item: (item.order, item.name)))

    def contexts(self) -> tuple[ContextContribution, ...]:
        return tuple(sorted(self._contexts.values(), key=lambda item: (item.order, item.name)))

    def _ensure_mutable(self) -> None:
        if self._frozen:
            raise RuntimeError("prompt registry is frozen")
