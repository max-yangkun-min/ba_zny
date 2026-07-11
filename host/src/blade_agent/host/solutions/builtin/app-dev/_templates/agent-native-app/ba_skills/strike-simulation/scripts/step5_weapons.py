"""步骤5: 武器-目标分配 — 读step1+step2+step4数据，只传策略参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from _common.engines.missile_types import assign_combo, MISSILE_CATALOG
from scripts._helpers import load_step_data, save_step_output
from scripts.consts import STEP1_DIR, STEP2_DIR, STEP4_DIR, STEP5_DIR
# ── 打击风格定义 ──
_ALL3 = ["YJ-21", "YJ-18", "YJ-83"]
STRIKE_STYLES = {
    1: {"name": "经济饱和", "description": "成本最低,少量高弹道+大量经济弹",
        "types": {1: ["YJ-21", "YJ-83"], 2: ["YJ-21", "YJ-83"], 3: ["YJ-21", "YJ-83"]}},
    2: {"name": "均衡打击", "description": "每型舰都有高/低/中三种弹道(默认)",
        "types": {1: _ALL3, 2: _ALL3, 3: _ALL3}},
    3: {"name": "高低协同", "description": "重点高+低弹道夹击,组合增益最大",
        "types": {1: ["YJ-21", "YJ-18"], 2: ["YJ-21", "YJ-18"], 3: ["YJ-21", "YJ-18"]}},
    4: {"name": "火力最大", "description": "大量高弹道,毁伤最强但最贵",
        "types": {1: _ALL3, 2: _ALL3, 3: ["YJ-21", "YJ-18"]}},
}
async def assign_weapons(session_dir: str, strategy: dict = None) -> dict:
    """步骤5: 武器-目标分配。自动读取 step1/step2/step4 数据。
    调用前必须先用 Ask Human Question 询问用户选择打击风格(1-4)。
    Args:
        strategy: strike_style(1=经济饱和 2=均衡打击 3=高低协同 4=火力最大)
    Example:
        strategy={"strike_style": 3}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    threat = load_step_data(session_dir, STEP2_DIR)
    deploy = load_step_data(session_dir, STEP4_DIR)
    s = strategy or {}
    style_level = s.get("strike_style", 2)
    style = STRIKE_STYLES.get(style_level, STRIKE_STYLES[2])
    # 从前序步骤自动构造 launchers 和 targets
    own_ships = sit.get("own_fleet", {}).get("ships", [])
    attack_positions = deploy.get("attack_positions", [])
    assessed = threat.get("assessed_ships", [])
    la_list = []
    for ap in attack_positions:
        ship_data = next((sh for sh in own_ships if sh["id"] == ap["id"]), {})
        la_list.append({
            "id": ap["id"], "axis": ap["axis"], "type": ship_data.get("type", "052D"),
            "missiles": ship_data.get("missiles", 8),
            "attack_lon": ap.get("attack_lon"), "attack_lat": ap.get("attack_lat"),
        })
    tg_list = [{"id": es["id"], "type": es["type"], "priority": es["priority_rank"],
                "defense_per_ship": es["defense"], "staying_power": es["staying_power"]}
               for es in assessed]
    result = assign_combo(la_list, tg_list, priority_type_map=style["types"])
    assignments = result["assignments"]
    result["strike_style"] = {"level": style_level, **style}
    # ── 构建四元组: (己方舰, 敌舰, 弹种, 弹数) + 经纬度 ──
    # 给每条 assigned_from 补上发射位置(attack_lon/lat)
    launcher_pos = {la["id"]: (la.get("attack_lon"), la.get("attack_lat")) for la in la_list}
    target_pos = {es["id"]: (es.get("lon"), es.get("lat")) for es in assessed}
    fire_plan = []  # 四元组列表
    for a in assignments:
        tid = a["target_id"]
        tlon, tlat = target_pos.get(tid, (None, None))
        a["target_lon"] = tlon
        a["target_lat"] = tlat
        for af in a["assigned_from"]:
            slon, slat = launcher_pos.get(af["ship"], (None, None))
            af["attack_lon"] = slon
            af["attack_lat"] = slat
            af["target_lon"] = tlon
            af["target_lat"] = tlat
            af["target_id"] = tid
            fire_plan.append({
                "source_ship": af["ship"],
                "source_axis": af["axis"],
                "source_lon": slon,
                "source_lat": slat,
                "target_id": tid,
                "target_type": a["target_type"],
                "target_lon": tlon,
                "target_lat": tlat,
                "missile_type": af["missile_type"],
                "missiles": af["missiles"],
            })
    result["fire_plan"] = fire_plan
    # ── Plot: 双图——上面堆叠柱状图，下面fire_plan四元组表 ──
    mtype_colors = {"YJ-21": "#E74C3C", "YJ-18": "#3498DB", "YJ-83": "#2ECC71"}
    mtype_names = {"YJ-21": "鹰击-21(高弹道)", "YJ-18": "鹰击-18(掠海)", "YJ-83": "鹰击-83(中弹道)"}
    sm = result["summary"]
    fig, (ax_bar, ax_tbl) = plt.subplots(2, 1, figsize=(14, 12),
                                          height_ratios=[1, 1.2],
                                          gridspec_kw={"hspace": 0.35})
    # ── 上图: 堆叠柱状图(按目标) ──
    labels = [f'{a["target_id"]}\n({a["target_type"]})' for a in assignments]
    x = np.arange(len(labels))
    bottoms = np.zeros(len(labels))
    for mtype in ["YJ-21", "YJ-18", "YJ-83"]:
        vals = [a.get("type_breakdown", {}).get(mtype, 0) for a in assignments]
        if any(v > 0 for v in vals):
            ax_bar.bar(x, vals, bottom=bottoms, color=mtype_colors[mtype],
                       label=mtype_names[mtype], edgecolor="black", linewidth=0.5)
            for i, v in enumerate(vals):
                if v > 0:
                    ax_bar.text(i, bottoms[i] + v / 2, f"{mtype}\n{v}",
                                ha="center", va="center", fontsize=8)
            bottoms += vals
    for i, a in enumerate(assignments):
        ax_bar.text(i, bottoms[i] + 0.5,
                    f'={a["assigned_missiles"]}发 P={a["expected_kill_prob"]*100:.0f}%\n'
                    f'x{a.get("combo_bonus", 1.0)} 费用{a["cost_wan_usd"]:.0f}万$',
                    ha="center", fontsize=8, color="#C0392B")
    ax_bar.set_title(
        f'武器-目标分配 — 风格Lv{style_level}({style["name"]}) | '
        f'总弹{sm["total_missiles_assigned"]}/{sm["total_missiles_available"]}发 | '
        f'费用{sm["total_cost_wan_usd"]:.0f}万$',
        fontsize=12, fontweight="bold")
    ax_bar.set_xticks(x)
    ax_bar.set_xticklabels(labels)
    ax_bar.set_ylabel("导弹数")
    ax_bar.legend(loc="upper right")
    # ── 下图: fire_plan四元组表格 ──
    ax_tbl.axis("off")
    table_data = []
    for fp in fire_plan:
        cat = MISSILE_CATALOG.get(fp["missile_type"], {})
        table_data.append([
            fp["source_ship"],
            f'轴{fp["source_axis"]}',
            fp["target_id"],
            f'{cat.get("name", fp["missile_type"])}',
            f'{fp["missiles"]}发',
            f'{cat.get("trajectory", "?")}弹道',
            f'{fp["missiles"] * cat.get("warhead_kg", 200)}kg',
        ])
    col_labels = ["己方舰", "轴", "目标舰", "弹种", "弹数", "弹道", "战斗部"]
    col_colors = ["#D6EAF8"] * 3 + ["#FADBD8"] * 4
    tbl = ax_tbl.table(cellText=table_data, colLabels=col_labels,
                       cellLoc="center", loc="center")
    tbl.auto_set_font_size(False)
    tbl.set_fontsize(9)
    tbl.scale(1, 1.4)
    # 表头颜色
    for j, c in enumerate(col_colors):
        tbl[0, j].set_facecolor(c)
        tbl[0, j].set_text_props(fontweight="bold")
    # 弹种颜色
    for i, fp in enumerate(table_data):
        mt = fire_plan[i]["missile_type"]
        if mt in mtype_colors:
            tbl[i + 1, 3].set_facecolor(mtype_colors[mt] + "30")  # 半透明
    ax_tbl.set_title("火力分配四元组 (己方舰 → 目标舰 → 弹种 → 弹数)",
                     fontsize=12, fontweight="bold", pad=10)
    fig.tight_layout()
    # ── Save ──
    total_assigned = sm["total_missiles_assigned"]
    total_available = sm["total_missiles_available"]
    total_cost = sm["total_cost_wan_usd"]
    assignments_detail = "\n".join(
        f"- **{a['target_id']}** ({a['target_type']}): "
        f"分配{a['assigned_missiles']}发, "
        f"弹种={'+'.join(f'{mt}x{cnt}' for mt,cnt in a.get('type_breakdown',{}).items())}, "
        f"弹道组合={'+'.join(a.get('trajectories', []))}, "
        f"组合增益x{a.get('combo_bonus', 1.0)}, "
        f"预期毁伤={a['expected_kill_prob']*100:.0f}%, "
        f"费用{a['cost_wan_usd']:.0f}万$"
        for a in assignments
    )
    fp_detail = "\n".join(
        f"- {fp['source_ship']}(轴{fp['source_axis']}) → {fp['target_id']}: "
        f"{fp['missile_type']}x{fp['missiles']}"
        for fp in fire_plan
    )
    styles_table = "\n".join(
        f"| {lv} | {info['name']} | {info['description']} |"
        + (" ← 当前" if lv == style_level else "")
        for lv, info in STRIKE_STYLES.items()
    )
    explain = f"""# 步骤5: 武器-目标分配 — 解释文档
## 打击风格
- **当前风格**: Lv{style_level} ({style['name']}) — {style['description']}
### 风格选项
| 级别 | 名称 | 特点 |
|------|------|------|
{styles_table}
## 计算结果
- **总导弹分配**: {total_assigned}/{total_available}发 (使用率{total_assigned/max(total_available,1)*100:.0f}%)
- **总费用**: {total_cost:.0f}万美元
- **目标数**: {len(assignments)}个
### 各目标分配详情
{assignments_detail}
## 图表说明
- 堆叠柱状图: 每个目标的导弹分配, X轴=目标舰, Y轴=导弹数
- 红色段: YJ-21 鹰击-21 (高弹道, 高超音速)
- 蓝色段: YJ-18 鹰击-18 (掠海弹道, 亚超结合)
- 绿色段: YJ-83 鹰击-83 (中弹道, 亚音速)
- 柱顶标注: 总弹数、预期毁伤概率、费用和组合增益
## 决策参数
- strike_style = Lv{style_level} ({style["name"]})
  - Lv1 经济饱和: 多用YJ-83, 成本最低
  - Lv2 均衡打击: 三种弹道都有(默认)
  - Lv3 高低协同: 高+低弹道夹击, 增益最大
  - Lv4 火力最大: 大量YJ-21, 毁伤最强
## 数据来源
- 己方舰艇弹药: step1_situation/data.json → own_fleet.ships[].missiles
- 目标优先级: step2_threat/data.json → assessed_ships[].priority_rank
- 攻击阵位: step4_deployment/data.json → attack_positions[]
- 弹种参数: missile_types.py → MISSILE_CATALOG
"""
    mechanism = f"""# 步骤5: 武器-目标分配 — 运行机理文档
## 算法
### 多弹种组合分配 (assign_combo)
```
输入: launchers[] (舰艇+载弹量+阵位), targets[] (目标+优先级+防御力)
输出: assignments[] (每目标的弹种分配、弹道组合、毁伤概率)
```
### 弹道组合增益
```
高弹道(YJ-21) + 掠海(YJ-18) → 组合增益 x1.3 (上下夹击)
掠海(YJ-18) + 中弹道(YJ-83) → 组合增益 x1.15 (高低搭配)
三弹种混合 → 组合增益 x1.4 (多维饱和)
单弹种 → 无增益 x1.0
```
### 毁伤概率计算
```
P_kill = 1 - (1 - p_hit)^(n_effective)
n_effective = n_missiles × combo_bonus - defense_intercept
p_hit = 单发命中概率 (YJ-21=0.85, YJ-18=0.75, YJ-83=0.65)
```
### 分配优先级规则
```
P1目标(航母) → 优先分配YJ-21+YJ-18 (最高增益组合)
P2目标(巡洋舰) → YJ-18+YJ-83
P3目标(驱逐舰) → YJ-18为主
P4目标(护卫舰) → YJ-83为主(经济型)
```
## 计算流程
1. 读取步骤1的己方舰艇及弹药信息
2. 读取步骤2的目标优先级排序
3. 读取步骤4的攻击阵位 → 构建launcher列表
4. 调用 assign_combo() 执行多弹种组合分配
5. 计算各目标的弹道组合增益和预期毁伤概率
6. 汇总: 总弹{total_assigned}发, 费用{total_cost:.0f}万$
## 引擎函数
- `assign_combo(launchers, targets)` → 多弹种组合分配主函数
- `calc_combo_bonus(missile_types)` → 弹道组合增益计算
- `MISSILE_CATALOG` → 弹种参数字典(速度、射程、命中率、费用)
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| strategy_type | balanced | 打击策略 | economy=节约, max_firepower=全力 |
"""
    type_summary = ", ".join(f"{mt}×{cnt}" for mt, cnt in
                              sorted(set((fp["missile_type"], sum(1 for f in fire_plan if f["missile_type"] == fp["missile_type"]))
                                         for fp in fire_plan)))
    avg_kill = sum(a["expected_kill_prob"] for a in assignments) / max(len(assignments), 1)
    summary = f"""# 步骤5: 武器-目标分配 — 摘要
## 本阶段任务
根据目标优先级和攻击阵位，为每个目标分配最优弹种组合，实现多弹道饱和打击，并计算预期毁伤概率。
## 核心结论
- 打击风格: **Lv{style_level}（{style['name']}）** — {style['description']}
- 总导弹分配: **{total_assigned}/{total_available}发**（使用率{total_assigned/max(total_available,1)*100:.0f}%）
- 总费用: **{total_cost:.0f}万美元**
- 打击 **{len(assignments)}** 个目标，平均预期毁伤 **{avg_kill*100:.0f}%**
## 各目标分配概览
| 目标 | 类型 | 导弹数 | 弹道组合 | 增益 | 预期毁伤 | 费用(万$) |
|------|------|--------|----------|------|---------|-----------|
""" + "\n".join(
        f"| {a['target_id']} | {a['target_type']} | {a['assigned_missiles']}发 "
        f"| {'+'.join(a.get('trajectories', []))} | x{a.get('combo_bonus', 1.0)} "
        f"| {a['expected_kill_prob']*100:.0f}% | {a['cost_wan_usd']:.0f} |"
        for a in assignments
    ) + f"""
## 火力分配四元组（共{len(fire_plan)}条）
每条记录: 己方舰(攻击轴) → 目标舰 → 弹种 × 数量
## 后续衔接
步骤6（3D弹道图）和步骤7（航线TOT）均读取本步骤的 fire_plan 四元组确定打击关系和弹道类型。
"""
    return save_step_output(session_dir, STEP5_DIR, result, fig, explain, mechanism, summary)
