"""Stdout renderer for single-shot TUI mode."""

from __future__ import annotations

from typing import Any

from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection

from .event_bridge import display_tool_name


class StdoutDisplay:
    """Minimal event handler for single-shot mode: streams text to stdout."""

    def __init__(self, verbose: bool = False) -> None:
        self.verbose = verbose
        self._has_streamed = False
        self._projection_builder = ProjectionBuilder(display_tool_name)
        self._thinking_by_turn: dict[str, str] = {}
        self._text_by_turn: dict[str, str] = {}
        self._seen_tool_calls: set[str] = set()
        self._seen_tool_results: set[str] = set()

    def on_event(self, event: Any) -> None:
        import sys

        if event.type == "system:error":
            print(f"  [ERROR] {event.payload.get('message', '')}")
            return

        projection = self._projection_builder.on_event(event)
        projections = projection if isinstance(projection, list) else [projection]

        for item in projections:
            if item is None:
                continue

            if isinstance(item, PatchEnvelope):
                turn_payload = item.data.get("turn")
                if not isinstance(turn_payload, dict):
                    continue
                turn = TurnProjection.model_validate(turn_payload)
            else:
                turn = item

            if turn.role == "system":
                for block in turn.blocks:
                    if block.type != "system_notification" or not isinstance(block.content, dict):
                        continue
                    title = str(
                        block.content.get("title")
                        or block.content.get("notification_type")
                        or "system"
                    )
                    detail = block.content.get("detail")
                    print(title if detail in (None, "") else f"{title}: {detail}")
                continue

            thinking = "".join(
                str(block.content) for block in turn.blocks if block.type == "thinking"
            )
            text = "".join(str(block.content) for block in turn.blocks if block.type == "text")

            previous_thinking = self._thinking_by_turn.get(turn.turn_id, "")
            if self.verbose and thinking.startswith(previous_thinking):
                delta_thinking = thinking[len(previous_thinking) :]
                if delta_thinking:
                    sys.stdout.write(f"\033[2m{delta_thinking}\033[0m")
                    sys.stdout.flush()

            previous_text = self._text_by_turn.get(turn.turn_id, "")
            delta_text = text[len(previous_text) :] if text.startswith(previous_text) else text
            if delta_text:
                sys.stdout.write(delta_text)
                sys.stdout.flush()
                self._has_streamed = True

            for tool_call in turn.tool_calls:
                if tool_call.id not in self._seen_tool_calls:
                    self._seen_tool_calls.add(tool_call.id)
                    print(f"\n  [tool] {tool_call.display_name or tool_call.tool_name}...")
                if tool_call.result and tool_call.id not in self._seen_tool_results:
                    self._seen_tool_results.add(tool_call.id)
                    result = tool_call.result if self.verbose else tool_call.result[:80]
                    print(f"  [tool] -> {result}")

            self._thinking_by_turn[turn.turn_id] = thinking
            self._text_by_turn[turn.turn_id] = text
            if turn.status != "streaming":
                if self._has_streamed:
                    sys.stdout.write("\n")
                    sys.stdout.flush()
                self._thinking_by_turn.pop(turn.turn_id, None)
                self._text_by_turn.pop(turn.turn_id, None)

    @property
    def has_streamed_text(self) -> bool:
        return self._has_streamed
