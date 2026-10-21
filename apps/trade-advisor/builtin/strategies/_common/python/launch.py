"""Use a deployment-prepared MCP runtime. Never install packages during research."""
import os
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
candidates = [
    os.environ.get("TRADE_STRATEGY_PYTHON"),
    "/opt/trade-advisor/strategy-python/bin/python",
    str(root / ".venv" / "bin" / "python"),
    sys.executable,
]
for candidate in dict.fromkeys(p for p in candidates if p):
    if not Path(candidate).is_file():
        continue
    check = subprocess.run(
        [candidate, "-c", "import importlib.metadata; assert importlib.metadata.version('mcp') == '1.30.0'; from mcp.server.fastmcp import FastMCP"],
        stdout=sys.stderr, stderr=subprocess.DEVNULL, check=False,
    )
    if check.returncode == 0:
        os.execv(candidate, [candidate, str(root / "server.py")])
        break
else:
    print("策略 MCP 运行时未准备：请部署 Trade Advisor 专用沙盒镜像，或预装 mcp==1.30.0 并设置 TRADE_STRATEGY_PYTHON。研究过程中不会联网安装依赖。", file=sys.stderr)
    sys.exit(1)
