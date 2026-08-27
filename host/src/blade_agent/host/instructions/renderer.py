"""Render merged instruction files into the model-visible XML envelope."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace
from html import escape

import jinja2

from .types import (
    InstructionBlock,
    InstructionDiagnostic,
    InstructionReadResult,
    RenderedInstructions,
)

MAX_AGENT_INSTRUCTIONS_BYTES = 128 * 1024
TRUNCATION_MARKER = "[TRUNCATED: overall agent instructions byte limit reached]"

_TEMPLATE_ENV = jinja2.Environment(
    loader=jinja2.BaseLoader(),
    autoescape=False,
    undefined=jinja2.StrictUndefined,
    keep_trailing_newline=True,
)


def render_agent_instructions(
    read_result: InstructionReadResult,
    *,
    max_bytes: int = MAX_AGENT_INSTRUCTIONS_BYTES,
) -> RenderedInstructions:
    """Render every scope into one envelope (the pre-split shape)."""
    blocks, diagnostics = render_instruction_blocks(
        read_result,
        max_bytes=max_bytes,
    )
    return RenderedInstructions(
        content=wrap_instruction_blocks(blocks),
        diagnostics=diagnostics,
    )


def wrap_instruction_blocks(blocks: Sequence[InstructionBlock]) -> str:
    """Wrap a subset of rendered blocks in one ``<agent_instructions>`` envelope."""
    if not blocks:
        return ""
    return "".join(
        ("<agent_instructions>\n", *(block.body for block in blocks), "</agent_instructions>")
    )


def render_instruction_blocks(
    read_result: InstructionReadResult,
    *,
    max_bytes: int = MAX_AGENT_INSTRUCTIONS_BYTES,
) -> tuple[tuple[InstructionBlock, ...], tuple[InstructionDiagnostic, ...]]:
    """Render each document into its own block under one shared byte budget.

    The budget stays global and is spent in scope order, exactly as before the
    split. Per-atom budgets would triple the worst-case instruction size to buy
    isolation on a path that only triggers above 128KB of instruction files.
    """
    diagnostics = list(read_result.diagnostics)
    rendered_documents: list[tuple[int, str, str, str]] = []

    for document in read_result.documents:
        try:
            content = render_instruction_document(document)
        except Exception:
            diagnostics[document.diagnostic_index] = replace(
                diagnostics[document.diagnostic_index],
                adopted=False,
                rejection_reason="template-render-failed",
            )
            continue
        rendered_documents.append(
            (
                document.diagnostic_index,
                document.scope,
                document.agent_visible_path,
                content,
            )
        )

    if not rendered_documents:
        return (), tuple(diagnostics)

    opening = "<agent_instructions>\n"
    closing = "</agent_instructions>"
    blocks: list[InstructionBlock] = []
    used = _byte_len(opening)
    exhausted = False
    for position, (diagnostic_index, scope, visible_path, content) in enumerate(
        rendered_documents
    ):
        if exhausted:
            diagnostics[diagnostic_index] = _overall_truncated(
                diagnostics[diagnostic_index], adopted=False
            )
            continue

        header = (
            f'  <instruction_file scope="{escape(scope, quote=True)}" '
            f'path="{escape(visible_path, quote=True)}">\n'
        )
        footer = "\n  </instruction_file>\n"
        full_block = f"{header}{content}{footer}"
        if max_bytes - used - _byte_len(full_block) - _byte_len(closing) >= 0:
            blocks.append(
                InstructionBlock(
                    scope=scope,
                    diagnostic_index=diagnostic_index,
                    body=full_block,
                )
            )
            used += _byte_len(full_block)
            continue

        marker = f"\n{TRUNCATION_MARKER}"
        content_budget = (
            max_bytes
            - used
            - _byte_len(header)
            - _byte_len(marker)
            - _byte_len(footer)
            - _byte_len(closing)
        )
        if content_budget >= 0:
            partial = _truncate_utf8(content, content_budget)
            body = f"{header}{partial}{marker}{footer}"
            blocks.append(
                InstructionBlock(
                    scope=scope,
                    diagnostic_index=diagnostic_index,
                    body=body,
                )
            )
            used += _byte_len(body)
            diagnostics[diagnostic_index] = _overall_truncated(
                diagnostics[diagnostic_index],
                adopted=bool(partial),
            )
        else:
            global_marker = f"  <truncation>{TRUNCATION_MARKER}</truncation>\n"
            if used + _byte_len(global_marker) + _byte_len(closing) <= max_bytes:
                blocks.append(
                    InstructionBlock(
                        scope=scope,
                        diagnostic_index=diagnostic_index,
                        body=global_marker,
                    )
                )
                used += _byte_len(global_marker)
            diagnostics[diagnostic_index] = _overall_truncated(
                diagnostics[diagnostic_index], adopted=False
            )
        exhausted = True
        for later_index, *_rest in rendered_documents[position + 1 :]:
            diagnostics[later_index] = _overall_truncated(
                diagnostics[later_index], adopted=False
            )

    if used + _byte_len(closing) > max_bytes:
        raise RuntimeError("agent instruction renderer exceeded its byte limit")
    return tuple(blocks), tuple(diagnostics)


def render_instruction_document(document: object) -> str:
    """Render one instruction document with the same strict template rules.

    Callers may use this before choosing between a Session snapshot and its
    persisted fallback. Keeping the operation here prevents discovery and the
    final renderer from disagreeing about whether a template is usable.
    """
    content = str(getattr(document, "content"))
    if not bool(getattr(document, "is_template")):
        return content
    template_context = dict(getattr(document, "template_context"))
    return _TEMPLATE_ENV.from_string(content).render(**template_context)


def _overall_truncated(
    diagnostic: InstructionDiagnostic,
    *,
    adopted: bool,
) -> InstructionDiagnostic:
    return replace(
        diagnostic,
        adopted=adopted,
        rejection_reason=(None if adopted else "overall-byte-limit"),
        truncated=True,
    )


def _truncate_utf8(content: str, byte_limit: int) -> str:
    if byte_limit <= 0:
        return ""
    raw = content.encode("utf-8")
    if len(raw) <= byte_limit:
        return content
    return raw[:byte_limit].decode("utf-8", errors="ignore")


def _byte_len(content: str) -> int:
    return len(content.encode("utf-8"))
