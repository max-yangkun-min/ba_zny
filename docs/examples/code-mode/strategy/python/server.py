"""stdio is reserved for MCP; application logs belong on stderr."""

import json
import logging
from pathlib import Path

from compute import screen as select
from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO)
mcp = FastMCP("code-mode-strategy")


class Bar(BaseModel):
    code: str
    close: float


class Selected(BaseModel):
    selected: list[str]
    analyzed: int


@mcp.tool()
def screen(bars: list[Bar], min_close: float) -> Selected:
    """Filter structured bars without sending the input array to the model."""
    return Selected(
        selected=select([bar.model_dump() for bar in bars], min_close),
        analyzed=len(bars),
    )


@mcp.tool()
def screen_file(path: str, min_close: float) -> Selected:
    """Read a sandbox JSONL table directly; only a file path crosses MCP."""
    with Path(path).open(encoding="utf-8") as source:
        bars = [Bar.model_validate(json.loads(line)) for line in source if line.strip()]
    return screen(bars, min_close)


if __name__ == "__main__":
    mcp.run(transport="stdio")
