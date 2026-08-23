"""Render a frozen PromptRegistry into one request assembly."""

from __future__ import annotations

import asyncio
from inspect import iscoroutinefunction

from blade_agent.host.prompting.diagnostics import (
    context_result_chars,
    context_result_status,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    AssembleContext,
    AssembledContext,
    AssemblyTrace,
    ContextTrace,
    Present,
    AssembledPrompt,
    SectionTrace,
    Unavailable,
)


class PromptAssembler:
    def __init__(self, registry: PromptRegistry) -> None:
        self._registry = registry.freeze()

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
        return await self.assemble_contexts(context, system=system)

    async def assemble_contexts(
        self,
        context: AssembleContext,
        *,
        system: AssembledPrompt,
    ) -> AssembledPrompt:
        """Render Contexts and combine them with an existing System assembly."""
        contexts: list[AssembledContext] = []
        traces: list[ContextTrace] = []
        for contribution in self._registry.contexts():
            if iscoroutinefunction(contribution.render):
                result = await contribution.render(context)
            else:
                result = await asyncio.to_thread(contribution.render, context)
            source = result.value.source if isinstance(result, Present) else None
            error_code = result.error_code if isinstance(result, Unavailable) else None
            contexts.append(
                AssembledContext(
                    name=contribution.name,
                    order=contribution.order,
                    result=result,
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
