"""Console entry for `blade-agent` (uvicorn server)."""

from __future__ import annotations

import os

DEFAULT_PORT = 8020
DEFAULT_BACKLOG = 2048
PORT_ENV_VAR = "BLADE_AGENT_PORT"


def _server_port() -> int:
    value = os.environ.get(PORT_ENV_VAR, "").strip()
    if not value:
        return DEFAULT_PORT
    try:
        return int(value)
    except ValueError:
        return DEFAULT_PORT


def main() -> None:
    from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio

    configure_windows_subprocess_asyncio()

    import uvicorn

    uvicorn.run(
        "blade_agent.server.app:create_app",
        factory=True,
        host="0.0.0.0",
        port=_server_port(),
        backlog=DEFAULT_BACKLOG,
        reload=False,
    )


if __name__ == "__main__":
    main()
