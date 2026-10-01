"""R5 durable cursors and temporary delta deduplication for Socket.IO streams."""
from __future__ import annotations

from typing import Any, TypeGuard


def _positive(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


class LogCursor:
    def __init__(self) -> None:
        self.sequence = 0
        self.epoch = 0
        self._deltas: dict[int, int] = {}

    def consume(self, events: list[Any]) -> list[dict[str, Any]]:
        accepted: list[dict[str, Any]] = []
        for event in events:
            if not isinstance(event, dict) or not isinstance(event.get("payload"), dict):
                continue
            kind, payload = event.get("type"), event["payload"]
            if kind == "log:retract":
                self._deltas.clear()
                accepted.append(event)
                continue
            if kind == "log:record":
                seq, nested = event.get("log_seq"), payload.get("events")
                if not _positive(seq) or seq <= self.sequence or not isinstance(nested, list):
                    continue
                epoch = payload.get("epoch")
                if _positive(epoch) and epoch != self.epoch:
                    self.epoch = epoch
                    self._deltas.clear()
                accepted.extend(item for item in nested if isinstance(item, dict))
                if payload.get("kind") in {"step_end", "run_end", "truncate"}:
                    self._deltas = {step: delta for step, delta in self._deltas.items() if step > seq}
                self.sequence = seq
                continue
            step, delta = event.get("step_log_seq"), event.get("delta_seq")
            if kind == "llm:stream:reset" and _positive(step):
                self._deltas.pop(step, None)
            if _positive(step) and _positive(delta):
                if delta <= self._deltas.get(step, 0):
                    continue
                self._deltas[step] = delta
            if kind == "log:delta" and isinstance(payload.get("events"), list):
                accepted.extend(item for item in payload["events"] if isinstance(item, dict))
            else:
                accepted.append(event)
        return accepted
