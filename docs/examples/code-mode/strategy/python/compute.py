"""Ordinary calculation code, independent of the MCP adapter."""


def screen(bars: list[dict], min_close: float) -> list[str]:
    return sorted({bar["code"] for bar in bars if bar["close"] >= min_close})
