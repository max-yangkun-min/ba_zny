from __future__ import annotations

import uvicorn


def main() -> None:
    uvicorn.run(
        "blade_agent_gateway.app:create_app",
        factory=True,
        host="0.0.0.0",
        port=9990,
        loop="uvloop",
        http="httptools",
        ws="websockets",
    )


if __name__ == "__main__":
    main()
