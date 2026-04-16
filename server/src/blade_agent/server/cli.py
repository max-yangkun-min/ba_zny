"""Console entry for `blade-agent` (uvicorn server)."""

from __future__ import annotations


def main() -> None:
    import uvicorn

    uvicorn.run(
        "blade_agent.server.app:create_app",
        factory=True,
        host="0.0.0.0",
        port=8020,
    )


if __name__ == "__main__":
    main()
