"""Console entry for `blade-agent` (uvicorn server)."""

from __future__ import annotations

import os


def main() -> None:
    import uvicorn

    host = os.environ.get("BLADE_AGENT_HOST", "0.0.0.0")
    port = int(os.environ.get("BLADE_AGENT_PORT", "8927"))
    uvicorn.run(
        "blade_agent.server.app:create_app",
        factory=True,
        host=host,
        port=port,
    )


if __name__ == "__main__":
    main()
