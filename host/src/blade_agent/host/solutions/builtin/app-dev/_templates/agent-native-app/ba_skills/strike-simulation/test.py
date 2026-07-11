#!/usr/bin/env python3
"""航母编队多轴反舰饱和打击 — 9步全链路测试(经纬度版).

参数设计原则:
  - 数据通过 session_dir 文件流转，不重复传
  - 每步只传 session_dir + 决策参数(大模型可调)
"""
import asyncio
import os
import sys
import time
import importlib.util

SKILL_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SKILL_DIR)
sys.path.insert(0, os.path.join(SKILL_DIR, "scripts"))
OUTPUT = os.path.join(SKILL_DIR, "output")


def load_tools():
    spec = importlib.util.spec_from_file_location("tools", os.path.join(SKILL_DIR, "tools.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sp(num, name, result, t0):
    elapsed = time.time() - t0
    print(f"  步骤{num}: {name} ✓ ({elapsed:.1f}s) → {result}")


async def main():
    print("=" * 60)
    print("  航母编队多轴反舰饱和打击 — 9步全链路测试")
    print("  参数: 数据通过 session_dir 文件流转, 每步只传决策参数")
    print("=" * 60)

    s = load_tools()
    out = OUTPUT
    from scripts._helpers import load_step_data
    from scripts.consts import (
        STEP1_DIR,
        STEP2_DIR,
        STEP3_DIR,
        STEP4_DIR,
        STEP5_DIR,
        STEP7_DIR,
        STEP8_DIR,
        STEP9_DIR,
    )

    # 步骤1: 态势感知
    t0 = time.time()
    r1 = await s.acquire_situation(session_dir=out)
    sp(1, "态势感知(零参数)", r1, t0)
    sit = load_step_data(out, STEP1_DIR)
    print(f"    → {sit['own_fleet']['name']} vs {sit['enemy_fleet']['name']}")
    print(f"    → 距离{sit['situation']['distance_km']:.0f}km 方位{sit['situation']['bearing_deg']:.0f}°")

    # 步骤2: 威胁评估
    t0 = time.time()
    r2 = await s.assess_enemy_fleet(
        session_dir=out,
        weights={"defense_weight": 0.3, "attack_weight": 0.3, "value_weight": 0.4},
    )
    sp(2, "威胁评估(权重可调)", r2, t0)
    td = load_step_data(out, STEP2_DIR)
    print(f"    → {td['fleet_stats']['total_ships']}舰 SAM{td['fleet_stats']['total_sams']}枚")
    for es in td["assessed_ships"]:
        print(f"      P{es['priority_rank']} {es['id']}: 威胁分{es['threat_score']}")

    # 步骤3: 航渡
    t0 = time.time()
    r3 = await s.plan_transit(
        session_dir=out,
        params={"strike_range_km": 200, "transit_speed_kts": 25},
    )
    sp(3, "航渡(航速射程可调)", r3, t0)
    d3 = load_step_data(out, STEP3_DIR)
    print(f"    → 航渡{d3['transit_dist_km']:.0f}km {d3['transit_time_h']:.1f}h")

    # 步骤4: 阵型展开
    t0 = time.time()
    r4 = await s.plan_strike_deployment(
        session_dir=out,
        plan={"formation_type": "pincer", "num_axes": 3, "strike_range_km": 200},
    )
    sp(4, "展开(阵型/轴数可调)", r4, t0)
    dep = load_step_data(out, STEP4_DIR)
    print(f"    → {dep['formation_metrics']['num_axes']}轴 轴间角{dep['formation_metrics']['min_axis_separation_deg']:.0f}°")

    # 步骤5: 武器分配
    t0 = time.time()
    r5 = await s.assign_weapons(
        session_dir=out,
        strategy={"strategy_type": "balanced"},
    )
    sp(5, "武器分配(策略可调)", r5, t0)
    asgn = load_step_data(out, STEP5_DIR)
    print(f"    → 总弹{asgn['summary']['total_missiles_assigned']}/{asgn['summary']['total_missiles_available']}发 "
          f"费用{asgn['summary']['total_cost_wan_usd']:.0f}万$")
    for a in asgn["assignments"]:
        print(f"      {a['target_id']}: {a['type_breakdown']} x{a['combo_bonus']} P={a['expected_kill_prob']*100:.0f}%")

    # 步骤6: 3D弹道图
    t0 = time.time()
    r5b = await s.render_3d_strike(session_dir=out)
    sp(6, "3D弹道协同图", r5b, t0)

    # 步骤7: 航线+TOT
    t0 = time.time()
    r6 = await s.plan_routes_and_tot(
        session_dir=out,
        params={"terminal_range_km": 40},
    )
    sp(7, "航线+TOT", r6, t0)
    rt = load_step_data(out, STEP7_DIR)
    print(f"    → {rt['route_summary']['total_routes']}枚 T={rt['t_impact_s']:.0f}s")

    # 步骤8: 萨尔沃
    t0 = time.time()
    r7 = await s.simulate_salvo(session_dir=out)
    sp(8, "萨尔沃推演", r7, t0)
    f = load_step_data(out, STEP8_DIR)["final_result"]
    print(f"    → {f['outcome']}: 敌损{f['B_lost']:.0f}舰 己损{f['A_lost']:.0f}舰")

    # 步骤9: 综合态势图
    t0 = time.time()
    r8 = await s.render_battle_overview(session_dir=out)
    sp(9, "综合态势全景图", r8, t0)
    ov = load_step_data(out, STEP9_DIR)
    print(f"    → {ov['outcome']} 综合{ov['overall']}/100 费用{ov['total_cost']:.0f}万$")
    for dim, score in ov["scores"].items():
        bar = "#" * (score // 5) + "-" * (20 - score // 5)
        print(f"      {dim:8s}: [{bar}] {score}")

    png = sum(1 for r, d, f in os.walk(out) for fn in f if fn.endswith(".png"))
    md = sum(1 for r, d, f in os.walk(out) for fn in f if fn.endswith(".md"))
    print(f"\n  完成! {png}张图 + {md}份文档 → output/")


if __name__ == "__main__":
    asyncio.run(main())
