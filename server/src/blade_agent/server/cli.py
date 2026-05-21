"""Console entry for `blade-agent` (uvicorn server)."""

from __future__ import annotations

def main() -> None:
    from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio

    configure_windows_subprocess_asyncio()

    import uvicorn

    uvicorn.run(
        "blade_agent.server.app:create_app",
        factory=True,
        host="0.0.0.0",
        port=8020,
        reload=False,
    )


if __name__ == "__main__":
    main()
