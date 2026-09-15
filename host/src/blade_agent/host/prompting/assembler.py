"""Render a frozen PromptRegistry into one request assembly."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from dataclasses import replace
from inspect import iscoroutinefunction

from blade_agent.host.prompting.diagnostics import (
    context_result_chars,
    context_result_status,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    AssembleContext,
    AssembledContext,
    AssembledPrompt,
    AssemblyTrace,
    ContextContribution,
    ContextLoadContext,
    ContextResult,
    ContextServices,
    ContextTrace,
    Present,
    PriorContext,
    SectionTrace,
    Unavailable,
)

logger = logging.getLogger(__name__)

# One slow source must not hold the whole run hostage. The budget is a
# constructor parameter, never a deployment environment variable.
DEFAULT_LOAD_TIMEOUT_SECONDS = 5.0


def load_context_for_snapshot(
    context: AssembleContext,
    *,
    start_reason: str = "direct",
) -> ContextLoadContext:
    """Minimal load context for callers that only have a resolved snapshot.

    Loaders whose services were not wired answer ``Unavailable`` rather than
    reaching for process state they do not own.
    """
    return ContextLoadContext(
        snapshot=context,
        session_id=context.session_id,
        user_id=context.user_id,
        loop_name=context.loop_name,
        start_reason=start_reason,
        services=ContextServices(),
        shared=context.shared,
    )


class PromptAssembler:
    def __init__(
        self,
        registry: PromptRegistry,
        *,
        load_timeout_seconds: float = DEFAULT_LOAD_TIMEOUT_SECONDS,
    ) -> None:
        self._registry = registry.freeze()
        self._load_timeout = max(0.0, load_timeout_seconds)

    def assemble_system(self, context: AssembleContext) -> AssembledPrompt:
        """Render System Sections synchronously; async Contexts use ``assemble``."""
        parts: list[str] = []
        traces: list[SectionTrace] = []
        for section in self._registry.sections():
            rendered = section.render(context)
            text = rendered.strip() if rendered else ""
            status = "included" if text else "skipped"
            if text:
                parts.append(text)
            traces.append(
                SectionTrace(
                    name=section.name,
                    order=section.order,
                    status=status,
                    chars=len(text),
                )
            )
        return AssembledPrompt(
            system_prompt="\n\n".join(parts),
            contexts=(),
            trace=AssemblyTrace(system_sections=tuple(traces), contexts=()),
        )

    async def assemble(self, context: AssembleContext) -> AssembledPrompt:
        """Render System Sections and the full ordered expected Context list."""
        system = self.assemble_system(context)
        return await self.assemble_contexts(
            load_context_for_snapshot(context),
            system=system,
        )

    async def assemble_contexts(
        self,
        load_context: ContextLoadContext,
        *,
        system: AssembledPrompt,
        extra_contributions: Sequence[ContextContribution] = (),
    ) -> AssembledPrompt:
        """Load every Context concurrently, then emit in fixed ``(order, name)`` order.

        Results are ordered by the registry, never by network completion order.
        One failing or slow source degrades to ``Unavailable`` and never cancels
        its siblings.
        """
        contributions = tuple(
            sorted(
                (*self._registry.contexts(), *extra_contributions),
                key=lambda item: (item.order, item.name),
            )
        )
        loaded = await asyncio.gather(
            *(self._load_one(contribution, load_context) for contribution in contributions)
        )
        contexts: list[AssembledContext] = []
        traces: list[ContextTrace] = []
        for contribution, result in loaded:
            source = result.value.source if isinstance(result, Present) else None
            error_code = result.error_code if isinstance(result, Unavailable) else None
            prior = load_context.prior.get(contribution.name, PriorContext())
            retained_value = (
                prior.value
                if isinstance(result, Unavailable)
                and (
                    contribution.unavailable_retention == "baseline"
                    or prior.model_visible
                )
                else None
            )
            contexts.append(
                AssembledContext(
                    name=contribution.name,
                    order=contribution.order,
                    result=result,
                    update_format=contribution.update_format,
                    retained_value=retained_value,
                    injection_policy=contribution.injection_policy,
                )
            )
            traces.append(
                ContextTrace(
                    name=contribution.name,
                    order=contribution.order,
                    status=context_result_status(result),
                    chars=context_result_chars(result),
                    source_kind=source.kind if source is not None else None,
                    source_form=source.form if source is not None else None,
                    source_key=source.key if source is not None else None,
                    error_code=error_code,
                    injection_policy=contribution.injection_policy,
                )
            )
        return AssembledPrompt(
            system_prompt=system.system_prompt,
            contexts=tuple(contexts),
            trace=AssemblyTrace(
                system_sections=system.trace.system_sections,
                contexts=tuple(traces),
            ),
        )
    async def _load_one(
        self,
        contribution: ContextContribution,
        load_context: ContextLoadContext,
    ) -> tuple[ContextContribution, ContextResult]:
        prior = load_context.prior.get(contribution.name, PriorContext())
        context = replace(
            load_context,
            previous_value=prior.value,
            previous_content=prior.content,
        )
        try:
            if contribution.load is not None:
                return contribution, await asyncio.wait_for(
                    contribution.load(context), self._load_timeout
                )
            render = contribution.render
            assert render is not None  # registry guarantees exactly one of the two
            if iscoroutinefunction(render):
                return contribution, await asyncio.wait_for(
                    render(load_context.snapshot), self._load_timeout
                )
            return contribution, await asyncio.wait_for(
                asyncio.to_thread(render, load_context.snapshot), self._load_timeout
            )
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            logger.warning(
                "context source %s timed out after %.1fs (session=%s loop=%s)",
                contribution.name,
                self._load_timeout,
                load_context.session_id,
                load_context.loop_name,
            )
            return contribution, Unavailable(error_code="context-load-timeout")
        except Exception:
            logger.exception(
                "context source %s failed (session=%s loop=%s)",
                contribution.name,
                load_context.session_id,
                load_context.loop_name,
            )
            return contribution, Unavailable(error_code="context-load-failed")
