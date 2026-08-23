"""Prompt contribution registry with deterministic ordering."""

from __future__ import annotations

from blade_agent.host.prompting.types import (
    ContextContribution,
    ContextRenderer,
    SystemRenderer,
    SystemSection,
)


def _validate_order(order: int) -> None:
    if isinstance(order, bool) or not isinstance(order, int):
        raise TypeError("prompt contribution order must be a finite integer")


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
        self, *, name: str, order: int, render: ContextRenderer
    ) -> ContextContribution:
        self._ensure_mutable()
        _validate_order(order)
        if name in self._contexts:
            raise ValueError(f"duplicate User Context name: {name}")
        contribution = ContextContribution(name=name, order=order, render=render)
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
