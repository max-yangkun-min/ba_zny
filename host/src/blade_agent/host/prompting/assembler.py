"""Render a frozen PromptRegistry into one request assembly."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Sequence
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
    DEFAULT_LOAD_TIMEOUT_SECONDS,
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


class RequiredContextLoadError(RuntimeError):
    def __init__(
        self, source: str, retryable: bool, code: str,
        user_message: str = "无法读取本次请求所需的上下文，请检查访问权限或稍后重试。",
    ):
        super().__init__(f"{source}: {code}")
        self.source = source
        self.retryable = retryable
        self.code = code
        self.user_message = user_message


async def load_required_context(source: str, load: Awaitable[ContextResult]) -> ContextResult:
    try:
        result = await load
    except RequiredContextLoadError:
        raise
    except Exception as exc:
        raise RequiredContextLoadError(
            source, not isinstance(exc, (PermissionError, ValueError)), "context-load-failed"
        ) from exc
    if isinstance(result, Unavailable):
        raise RequiredContextLoadError(source, True, result.error_code or "context-load-failed")
    return result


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
        Required source failures cancel the remaining loaders.
        """
        contributions = tuple(
            sorted(
                (*self._registry.contexts(), *extra_contributions),
                key=lambda item: (item.order, item.name),
            )
        )
        tasks = [
            asyncio.create_task(self._load_one(contribution, load_context))
            for contribution in contributions
        ]
        try:
            loaded = await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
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
        async def load() -> ContextResult:
            if contribution.load is not None:
                return await contribution.load(context)
            render = contribution.render
            assert render is not None
            if iscoroutinefunction(render):
                return await render(load_context.snapshot)
            return await asyncio.to_thread(render, load_context.snapshot)

        timeout = contribution.timeout_seconds
        if timeout == DEFAULT_LOAD_TIMEOUT_SECONDS:
            timeout = self._load_timeout
        if contribution.failure_policy == "fail":
            return contribution, await load_required_context(
                contribution.name, asyncio.wait_for(load(), timeout)
            )
        try:
            return contribution, await asyncio.wait_for(load(), timeout)
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            logger.warning(
                "context source %s timed out (limit=%s) (session=%s loop=%s)",
                contribution.name,
                timeout,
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
