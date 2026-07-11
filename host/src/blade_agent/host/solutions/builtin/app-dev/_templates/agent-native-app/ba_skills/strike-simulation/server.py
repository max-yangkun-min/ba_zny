"""航母编队多轴反舰饱和打击 — MCP stdio server (9 tools)."""

import asyncio
import json
import os
import sys
from pathlib import Path

# Add scripts dir to import path so step modules resolve their internal imports
_scripts_dir = str(Path(__file__).resolve().parent / "scripts")
if _scripts_dir not in sys.path:
    sys.path.insert(0, _scripts_dir)

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import TextContent, Tool

# Step modules expose plain async functions. The agent calls them only through
# this MCP stdio server via mcp2cli.
from scripts.step1_situation import acquire_situation
from scripts.step2_threat import assess_enemy_fleet
from scripts.step3_transit import plan_transit
from scripts.step4_deployment import plan_strike_deployment
from scripts.step5_weapons import assign_weapons
from scripts.step6_3d_strike import render_3d_strike
from scripts.step7_routes import plan_routes_and_tot
from scripts.step8_salvo import simulate_salvo
from scripts.step9_overview import render_battle_overview
from scripts.consts import (
    STEP1_DIR,
    STEP2_DIR,
    STEP3_DIR,
    STEP4_DIR,
    STEP5_DIR,
    STEP6_DIR,
    STEP7_DIR,
    STEP8_DIR,
    STEP9_DIR,
)

SESSION_DIR = os.environ.get(
    "SESSION_DIR", str(Path(__file__).resolve().parent / "output")
)

server = Server("strike-simulation")

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _build_result(status_dict: dict, step_dir_name: str) -> list[TextContent]:
    """Return step result with figure path for markdown rendering."""
    result = dict(status_dict)
    fig_path = Path(SESSION_DIR) / step_dir_name / "figure.png"
    if fig_path.exists():
        result["figure"] = f"{step_dir_name}/figure.png"
    summary_path = Path(SESSION_DIR) / step_dir_name / "summary.md"
    if summary_path.exists():
        result["summary_file"] = f"{step_dir_name}/summary.md"
    return [TextContent(type="text", text=json.dumps(result, ensure_ascii=False))]


# ---------------------------------------------------------------------------
# Tool definitions
# ---------------------------------------------------------------------------

TOOLS: list[Tool] = [
    Tool(
        name="acquire_situation",
        description="步骤1: 态势感知 — 生成初始战场态势图(己方+敌方编队)",
        inputSchema={"type": "object", "properties": {}},
    ),
    Tool(
        name="assess_enemy_fleet",
        description=(
            "步骤2: 敌编队威胁评估 — 按权重排序目标优先级。"
            "权重策略: 1)均衡(def=0.3,atk=0.3,val=0.4) "
            "2)先灭威胁(0.1,0.6,0.3) 3)斩首(0.1,0.1,0.8) 4)自定义"
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "weights": {
                    "type": "object",
                    "description": "权重参数",
                    "properties": {
                        "defense_weight": {
                            "type": "number",
                            "description": "防御力权重, 默认0.3",
                        },
                        "attack_weight": {
                            "type": "number",
                            "description": "攻击力权重, 默认0.3",
                        },
                        "value_weight": {
                            "type": "number",
                            "description": "战略价值权重, 默认0.4",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="plan_transit",
        description="步骤3: 航渡机动规划 — 从当前位置到导弹射程圈边缘",
        inputSchema={
            "type": "object",
            "properties": {
                "params": {
                    "type": "object",
                    "description": "航渡参数",
                    "properties": {
                        "strike_range_km": {
                            "type": "number",
                            "description": "导弹射程(km), 200或400, 默认200",
                        },
                        "transit_speed_kts": {
                            "type": "number",
                            "description": "编队航速(节), 18/25/30, 默认25",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="plan_strike_deployment",
        description="步骤4: 攻击阵型展开 — 从航渡终点展开为多轴攻击阵位",
        inputSchema={
            "type": "object",
            "properties": {
                "plan": {
                    "type": "object",
                    "description": "阵型展开参数",
                    "properties": {
                        "formation_type": {
                            "type": "string",
                            "description": "pincer(钳形)/fan(扇形)/encirclement(包围), 默认pincer",
                        },
                        "num_axes": {
                            "type": "integer",
                            "description": "攻击轴数 2/3/4, 默认3",
                        },
                        "deployment_level": {
                            "type": "integer",
                            "description": "展开级别 1-4(30/60/90/120度), 默认2",
                        },
                        "strike_range_km": {
                            "type": "number",
                            "description": "导弹射程(km)",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="assign_weapons",
        description=(
            "步骤5: 武器-目标分配。"
            "打击风格: 1=经济饱和 2=均衡打击 3=高低协同 4=火力最大"
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "strategy": {
                    "type": "object",
                    "description": "武器分配策略",
                    "properties": {
                        "strike_style": {
                            "type": "integer",
                            "description": "打击风格(1-4), 默认2",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="render_3d_strike",
        description="步骤6: 3D弹道协同分析可视化",
        inputSchema={"type": "object", "properties": {}},
    ),
    Tool(
        name="plan_routes_and_tot",
        description="步骤7: 导弹航线规划 + TOT同步发射时刻表",
        inputSchema={
            "type": "object",
            "properties": {
                "params": {
                    "type": "object",
                    "description": "航线参数",
                    "properties": {
                        "terminal_range_km": {
                            "type": "number",
                            "description": "末端转换距离(km), 默认40",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="simulate_salvo",
        description="步骤8: Hughes萨尔沃齐射交换推演",
        inputSchema={
            "type": "object",
            "properties": {
                "params": {
                    "type": "object",
                    "description": "推演参数",
                    "properties": {
                        "max_rounds": {
                            "type": "integer",
                            "description": "最大推演轮次, 默认5",
                        },
                        "alpha": {
                            "type": "number",
                            "description": "己方每舰攻击力系数, 默认9.6",
                        },
                        "defense": {
                            "type": "number",
                            "description": "己方每舰防御力, 默认12.8",
                        },
                        "staying_power": {
                            "type": "number",
                            "description": "己方每舰抗毁力, 默认3",
                        },
                        "total_sams": {
                            "type": "integer",
                            "description": "己方防空导弹总数, 默认160",
                        },
                        "enemy_alpha": {
                            "type": "number",
                            "description": "敌方每舰攻击力系数, 默认5.6",
                        },
                    },
                }
            },
        },
    ),
    Tool(
        name="render_battle_overview",
        description="步骤9: 综合态势全景图 — 汇总所有步骤生成最终战场概览",
        inputSchema={"type": "object", "properties": {}},
    ),
]

# Map tool name → (coroutine, step_dir, extra_kwarg_name)
# extra_kwarg_name is the keyword for the optional dict param (None if no extra param)
_TOOL_MAP: dict[str, tuple] = {
    "acquire_situation": (acquire_situation, STEP1_DIR, None),
    "assess_enemy_fleet": (assess_enemy_fleet, STEP2_DIR, "weights"),
    "plan_transit": (plan_transit, STEP3_DIR, "params"),
    "plan_strike_deployment": (plan_strike_deployment, STEP4_DIR, "plan"),
    "plan_routes_and_tot": (plan_routes_and_tot, STEP7_DIR, "params"),
    "assign_weapons": (assign_weapons, STEP5_DIR, "strategy"),
    "render_3d_strike": (render_3d_strike, STEP6_DIR, None),
    "simulate_salvo": (simulate_salvo, STEP8_DIR, "params"),
    "render_battle_overview": (render_battle_overview, STEP9_DIR, None),
}


# ---------------------------------------------------------------------------
# MCP handlers
# ---------------------------------------------------------------------------


@server.list_tools()
async def list_tools() -> list[Tool]:
    return TOOLS


@server.call_tool()
async def call_tool(name: str, arguments: dict) -> list[TextContent]:
    entry = _TOOL_MAP.get(name)
    if entry is None:
        return [TextContent(type="text", text=json.dumps({"error": f"unknown tool: {name}"}))]

    tool_fn, step_dir_name, extra_kwarg = entry

    kwargs: dict = {"session_dir": SESSION_DIR}
    if extra_kwarg is not None and extra_kwarg in arguments:
        kwargs[extra_kwarg] = arguments[extra_kwarg]

    result = await tool_fn(**kwargs)

    return _build_result(result, step_dir_name)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


async def main():
    async with stdio_server() as (read_stream, write_stream):
        await server.run(read_stream, write_stream, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main())
