"""Emit Socket.IO event JSON schemas for frontend type generation."""

from __future__ import annotations

import json
import sys
from typing import Any

from pydantic import BaseModel

from blade_agent.server.socket_schemas import (
    ACK_EVENTS,
    CLIENT_TO_SERVER,
    SERVER_TO_CLIENT,
)


def _schema_for(model: type[BaseModel] | None) -> dict[str, Any] | None:
    if model is None:
        return None
    return model.model_json_schema()


def _schema_map(
    registry: dict[str, type[BaseModel] | None],
) -> dict[str, dict[str, Any] | None]:
    return {event: _schema_for(model) for event, model in registry.items()}


def main() -> None:
    payload = {
        "client_to_server": _schema_map(CLIENT_TO_SERVER),
        "server_to_client": _schema_map(SERVER_TO_CLIENT),
        "ack_events": _schema_map(ACK_EVENTS),
    }
    json.dump(payload, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
