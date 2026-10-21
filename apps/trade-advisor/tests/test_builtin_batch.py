"""Real stdio MCP contract tests using synthetic arithmetic inputs, no market requests."""
import copy
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1] / "builtin" / "strategies"


class BuiltinBatchTests(unittest.IsolatedAsyncioTestCase):
    async def check_strategy(self, slug, bars):
        with tempfile.TemporaryDirectory() as directory:
            for source in [ROOT / "_common/python/server.py", ROOT / "_common/python/launch.py", ROOT / slug / "python/compute.py"]:
                shutil.copy2(source, Path(directory) / source.name)
            params = StdioServerParameters(command=sys.executable, args=[str(Path(directory) / "launch.py")], env={"PIP_NO_INDEX": "1"})
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    self.assertIn("analyze_many", [tool.name for tool in tools.tools])
                    original = copy.deepcopy(bars)
                    individual = await session.call_tool("analyze", {"bars": bars, "parameters": {}})
                    batch = await session.call_tool("analyze_many", {"bars_by_code": {"600000.SH": bars, "bad": [], "mismatch": bars}, "parameters": {}})
                    self.assertFalse(batch.isError)
                    result = batch.structuredContent
                    self.assertEqual(result["results"], [individual.structuredContent])
                    self.assertEqual(set(result["errors"]), {"bad", "mismatch"})
                    self.assertEqual(bars, original)
                    too_many = await session.call_tool("analyze_many", {"bars_by_code": {str(i): [] for i in range(501)}, "parameters": {}})
                    self.assertTrue(too_many.isError)
            self.assertFalse((Path(directory) / ".venv").exists())

    async def test_gap_batch_preserves_single_result_and_partial_errors(self):
        await self.check_strategy("gap-up", [{"code": "600000.SH", "date": "2024-01-02", "close": 10}, {"code": "600000.SH", "date": "2024-01-03", "open": 10.3, "close": 10.4, "amount": 100000000}])

    async def test_trend_batch_preserves_single_result_and_partial_errors(self):
        await self.check_strategy("trend-pullback", [{"code": "600000.SH", "date": f"{i:03}", "close": 100 + i * .1, "volume": 50 if i >= 55 else 100} for i in range(60)])
