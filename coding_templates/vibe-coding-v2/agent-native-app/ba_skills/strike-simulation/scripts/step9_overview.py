"""步骤9: 综合战场态势全景图 — 读step1-step8全部数据，无决策参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.gridspec import GridSpec
from _common.engines.naval_formation import km_to_deg_lon
from _common.engines.plot_utils import draw_arrow
from scripts._helpers import load_step_data, save_step_output, _geo_plot_setup, create_geo_axes
from scripts.consts import (STEP1_DIR, STEP2_DIR, STEP3_DIR, STEP4_DIR,
                             STEP5_DIR, STEP7_DIR, STEP8_DIR, STEP9_DIR)
async def render_battle_overview(session_dir: str) -> dict:
    """步骤9: 综合战场态势全景图 + 9维评估雷达图。无决策参数。"""
    sit = load_step_data(session_dir, STEP1_DIR)
    threat = load_step_data(session_dir, STEP2_DIR)
    transit = load_step_data(session_dir, STEP3_DIR)
    deploy = load_step_data(session_dir, STEP4_DIR)
    assign = load_step_data(session_dir, STEP5_DIR)
    routes_tot = load_step_data(session_dir, STEP7_DIR)
    salvo = load_step_data(session_dir, STEP8_DIR)
    own_ships = sit.get("own_fleet", {}).get("ships", [])
    own_center = sit.get("own_fleet", {}).get("center", [110, 18])
    enemy_fleet = sit.get("enemy_fleet", {})
    enemy_ships = enemy_fleet.get("ships", [])
    enemy_center = enemy_fleet.get("center", [113, 16.5])
    te = transit.get("transit_end", [111.5, 17.3])
    cp = transit.get("conversion_point", [111, 17.5])
    strike_range = transit.get("strike_range_km", 200)
    transit_dist = transit.get("transit_dist_km", 0)
    transit_time = transit.get("transit_time_h", 0)
    attack_positions = deploy.get("attack_positions", [])
    axes_info = deploy.get("axes", [])
    routes = routes_tot.get("routes", [])
    t_impact = routes_tot.get("t_impact_s", 0)
    sync_metrics = routes_tot.get("sync_metrics", {})
    salvo_final = salvo.get("final_result", {})
    b_lost = salvo_final.get("B_lost", 0)
    b_remaining = salvo_final.get("B_remaining", 0)
    outcome = salvo_final.get("outcome", "")
    fig = plt.figure(figsize=(22, 16))
    gs = GridSpec(1, 2, width_ratios=[3, 1], figure=fig)
    _, ax = create_geo_axes(fig=fig, subplot_spec=gs[0, 0])
    _geo_plot_setup(ax)
    # 1. Own fleet
    for s in own_ships:
        m = "*" if "055" in s.get("type", "") else "s"
        ax.scatter(s["lon"], s["lat"], marker=m, s=150, c="#3498DB", edgecolors="navy", linewidths=1, zorder=7)
        ax.annotate(s["id"], (s["lon"], s["lat"]), textcoords="offset points", xytext=(5, 5), fontsize=7, color="navy")
    ax.annotate("己方编队(巡航)", (own_center[0], own_center[1]),
                textcoords="offset points", xytext=(-30, -20), fontsize=10, color="navy", fontweight="bold",
                bbox=dict(boxstyle="round", facecolor="#D6EAF8", alpha=0.9))
    # 2. Transit (solid line)
    ax.plot([own_center[0], cp[0], te[0]], [own_center[1], cp[1], te[1]],
            color="#2471A3", linewidth=3.5, linestyle="-", alpha=0.8, zorder=3)
    draw_arrow(ax, own_center[0], own_center[1], te[0], te[1], color="#2471A3", linewidth=3, style="-|>")
    mid_lon = (own_center[0] + te[0]) / 2
    mid_lat = (own_center[1] + te[1]) / 2
    ax.text(mid_lon + 0.1, mid_lat + 0.1, f"航渡{transit_dist:.0f}km\n{transit_time:.1f}h",
            fontsize=10, color="#2471A3", fontweight="bold",
            bbox=dict(boxstyle="round", facecolor="white", alpha=0.9))
    # 3. Conversion point
    ax.scatter(cp[0], cp[1], marker="o", s=400, facecolors="none", edgecolors="#E67E22", linewidths=3, zorder=8)
    ax.annotate("阵型转换点", (cp[0], cp[1]), textcoords="offset points", xytext=(10, 10),
                fontsize=10, color="#E67E22", fontweight="bold")
    # 4. Attack positions
    for ap in attack_positions:
        ax.scatter(ap["attack_lon"], ap["attack_lat"], marker="^", s=180, c="#1A5276",
                   edgecolors="black", linewidths=1, zorder=7)
        ax.annotate(f'{ap["id"]}(轴{ap["axis"]})', (ap["attack_lon"], ap["attack_lat"]),
                    textcoords="offset points", xytext=(5, 5), fontsize=7, color="#1A5276")
    for ap in attack_positions:
        draw_arrow(ax, cp[0], cp[1], ap["attack_lon"], ap["attack_lat"],
                   color="#5D6D7E", linewidth=1, style="->")
    # 5. Enemy fleet
    num_sunk = int(round(b_lost))
    for i, es in enumerate(enemy_ships):
        if i < num_sunk:
            ax.scatter(es["lon"], es["lat"], marker="X", s=500, c="#E74C3C",
                       edgecolors="darkred", linewidths=3, zorder=8)
        else:
            ax.scatter(es["lon"], es["lat"], marker="v", s=200, c="#E74C3C",
                       edgecolors="darkred", linewidths=1, zorder=7)
        ax.annotate(es["id"], (es["lon"], es["lat"]), textcoords="offset points",
                    xytext=(8, -12), fontsize=7, color="#922B21", fontweight="bold")
    ax.annotate("敌编队中心", (enemy_center[0], enemy_center[1]),
                textcoords="offset points", xytext=(10, 12), fontsize=11, color="#C0392B",
                fontweight="bold", bbox=dict(boxstyle="round", facecolor="#FADBD8", alpha=0.9))
    # 6. Missile routes (COLOR=trajectory type, LINESTYLE=axis)
    TRAJ_COLORS = {"high": "#E74C3C", "low": "#3498DB", "mid": "#2ECC71"}
    AXIS_LS = {1: "-", 2: "--", 3: ":", 4: "-."}
    for route in routes:
        axis = route.get("axis", 1)
        tt = route.get("trajectory_type", "low")
        color = TRAJ_COLORS.get(tt, "#999")
        ls = AXIS_LS.get(axis, "-")
        wps = route["waypoints"]
        lons = [wp["lon"] for wp in wps]
        lats = [wp["lat"] for wp in wps]
        ax.plot(lons[:3], lats[:3], color=color, linewidth=1.5, linestyle=ls, alpha=0.5, zorder=2)
        ax.plot(lons[2:], lats[2:], color=color, linewidth=3.5, linestyle=ls, alpha=0.8, zorder=2)
    # 7. Range circle
    deg_r = km_to_deg_lon(strike_range, enemy_center[1])
    rc = plt.Circle(enemy_center, deg_r, fill=False, linestyle="--", color="gray", alpha=0.5, linewidth=2,
                    transform=ax.transData)
    ax.add_patch(rc)
    ax.text(enemy_center[0], enemy_center[1] + deg_r + 0.05, f"射程{strike_range}km",
            ha="center", fontsize=10, color="gray")
    # 8. Scale bar + North arrow
    all_lon = [s["lon"] for s in own_ships] + [es["lon"] for es in enemy_ships] + \
              [ap["attack_lon"] for ap in attack_positions] + [te[0], cp[0]]
    all_lat = [s["lat"] for s in own_ships] + [es["lat"] for es in enemy_ships] + \
              [ap["attack_lat"] for ap in attack_positions] + [te[1], cp[1]]
    m = 0.5
    ax.set_extent([min(all_lon) - m, max(all_lon) + m,
                   min(all_lat) - m, max(all_lat) + m])
    # Scale bar (50km)
    sb_lon = min(all_lon) - m + 0.2
    sb_lat = min(all_lat) - m + 0.15
    avg_lat = sum(all_lat) / len(all_lat)
    scale_deg = km_to_deg_lon(50, avg_lat)
    ax.plot([sb_lon, sb_lon + scale_deg], [sb_lat, sb_lat], color="black", linewidth=3, zorder=10)
    ax.text(sb_lon + scale_deg / 2, sb_lat + 0.05, "50km", ha="center", fontsize=10, fontweight="bold")
    # North arrow
    na_lon = max(all_lon) + m - 0.3
    na_lat = max(all_lat) + m - 0.15
    ax.annotate("", xy=(na_lon, na_lat), xytext=(na_lon, na_lat - 0.2),
                arrowprops=dict(arrowstyle="-|>", color="black", lw=2))
    ax.text(na_lon, na_lat + 0.05, "N", ha="center", fontsize=14, fontweight="bold")
    # 9. Legend
    legend_elements = [
        plt.Line2D([0],[0], marker="*", color="w", markerfacecolor="#3498DB", markeredgecolor="navy", ms=14, label="己方航母"),
        plt.Line2D([0],[0], marker="s", color="w", markerfacecolor="#3498DB", markeredgecolor="navy", ms=10, label="己方战舰"),
        plt.Line2D([0],[0], marker="^", color="w", markerfacecolor="#1A5276", markeredgecolor="black", ms=10, label="攻击阵位"),
        plt.Line2D([0],[0], marker="X", color="w", markerfacecolor="#E74C3C", markeredgecolor="darkred", ms=14, label="敌舰(击沉)"),
        plt.Line2D([0],[0], color="#2471A3", lw=4, ls="-", label="航渡航线"),
        plt.Line2D([0],[0], color="gray", lw=2, ls="--", label="射程圈"),
        plt.Line2D([0],[0], color="#E74C3C", lw=4, ls="-", label="高弹道 YJ-21"),
        plt.Line2D([0],[0], color="#3498DB", lw=4, ls="-", label="掠海 YJ-18"),
        plt.Line2D([0],[0], color="#2ECC71", lw=4, ls="-", label="中弹道 YJ-83"),
        plt.Line2D([0],[0], color="#555", lw=2, ls="-", label="轴1 ──"),
        plt.Line2D([0],[0], color="#555", lw=2, ls="--", label="轴2 - -"),
        plt.Line2D([0],[0], color="#555", lw=2, ls=":", label="轴3 ···"),
    ]
    ax.legend(handles=legend_elements, loc="upper center", bbox_to_anchor=(0.5, -0.03),
              fontsize=10, ncol=6, framealpha=0.95, columnspacing=1.5)
    # 10. Radar chart (9 dims)
    ax_radar = fig.add_subplot(gs[0, 1], projection="polar")
    assign_summary = assign.get("summary", {})
    total_cost = assign_summary.get("total_cost_wan_usd", 0)
    total_warhead = assign_summary.get("total_warhead_kg", 0)
    scores = {
        "多轴展开": min(100, deploy.get("formation_metrics", {}).get("min_axis_separation_deg", 30) / 120 * 100),
        "饱和度": min(100, (sum(r.get("saturation_ratio", 1) for r in salvo.get("rounds", [{}])) /
                     max(len(salvo.get("rounds", [1])), 1)) * 50),
        "TOT同步": max(0, 100 - sync_metrics.get("max_arrival_error_s", 5) * 10),
        "毁伤比": (b_lost / max(b_lost + b_remaining, 1)) * 100,
        "己方生存": ((salvo_final.get("A_remaining", 5)) / max(salvo_final.get("A_remaining", 5) + salvo_final.get("A_lost", 0), 1)) * 100,
        "弹药效率": min(100, salvo_final.get("missile_efficiency", 0) * 300),
        "打击时间": max(0, 100 - (transit_time + t_impact / 3600) * 10),
        "毁伤效果": min(100, total_warhead / max(sum(es.get("staying_power", 3) for es in enemy_ships), 1) * 20),
        "经济消耗": min(100, 650000 / max(total_cost, 1) * 50),
    }
    scores = {k: round(v) for k, v in scores.items()}
    overall = round(sum(scores.values()) / len(scores))
    dims = list(scores.keys())
    vals = list(scores.values())
    angles = np.linspace(0, 2 * np.pi, len(dims), endpoint=False).tolist()
    angles += angles[:1]
    vals_c = vals + vals[:1]
    ax_radar.plot(angles, vals_c, "b-o", lw=2, ms=5)
    ax_radar.fill(angles, vals_c, "b", alpha=0.1)
    ax_radar.set_xticks(angles[:-1])
    ax_radar.set_xticklabels(dims, fontsize=8)
    ax_radar.set_ylim(0, 105)
    ax_radar.set_title(f"9维综合评估\n综合得分: {overall}/100", fontsize=12, fontweight="bold", pad=20)
    for a, v in zip(angles[:-1], vals):
        ax_radar.text(a, v + 5, str(v), ha="center", fontsize=8, color="#2980B9", fontweight="bold")
    # Title
    a_lost = salvo_final.get("A_lost", 0)
    total_missiles_n = sync_metrics.get("total_missiles", 0)
    ax.set_title(
        f"综合战场态势全景图 — {outcome}\n"
        f"己方{len(own_ships)}舰(损失{a_lost:.0f}) vs 敌方{len(enemy_ships)}舰(损失{b_lost:.0f}) "
        f"| {total_missiles_n}发导弹 T_impact={t_impact:.0f}s",
        fontsize=15, fontweight="bold", pad=15)
    fig.tight_layout()
    # ── Save ──
    data = {"outcome": outcome, "b_lost": b_lost, "a_lost": a_lost,
            "scores": scores, "overall": overall, "total_cost": total_cost}
    total_missiles_n = sync_metrics.get("total_missiles", 0)
    n_own_ships = len(own_ships)
    n_enemy_ships = len(enemy_ships)
    n_axes = len(axes_info)
    n_routes = len(routes)
    scores_detail = "\n".join(
        f"- **{dim}**: {score}/100" for dim, score in scores.items()
    )
    explain = f"""# 步骤9: 综合战场态势全景 — 解释文档
## 计算结果
- **作战结果**: {outcome}
- **己方编队**: {n_own_ships}舰, 损失{a_lost:.0f}舰, 存活{n_own_ships-a_lost:.0f}舰
- **敌方编队**: {n_enemy_ships}舰, 损失{b_lost:.0f}舰, 存活{b_remaining:.0f}舰
- **投入导弹**: {total_missiles_n}发, {n_routes}条航线
- **攻击轴数**: {n_axes}轴
- **同时到达时刻**: T+{t_impact:.0f}秒
- **航渡距离**: {transit_dist:.0f}km, 用时{transit_time:.1f}小时
- **导弹射程**: {strike_range}km
- **总费用**: {total_cost:.0f}万美元
- **综合评分**: {overall}/100
### 9维评估得分
{scores_detail}
## 图表说明
### 左图: 综合战场态势图
- 蓝色星号/方块: 己方舰艇(巡航位置), 星号=055型
- 深蓝实线+箭头: 航渡航线 (出发→转换点→终点)
- 橙色空心圆: 阵型转换点
- 深蓝三角: 攻击阵位(展开后)
- 灰色箭头: 从转换点到各攻击阵位的展开路径
- 红色/蓝色/绿色线: 导弹航线(颜色=弹道类型, 线型=攻击轴)
  - 红色=高弹道(YJ-21), 蓝色=掠海(YJ-18), 绿色=中弹道(YJ-83)
  - 实线=轴1, 虚线=轴2, 点线=轴3
- 红色大叉: 被击沉的敌舰
- 红色倒三角: 存活的敌舰
- 灰色虚线圆: 导弹射程圈{strike_range}km
- 比例尺: 左下角50km
- 指北针: 右上角N箭头
- 图例: 底部6列图例说明所有图元
### 右图: 9维雷达图
- 蓝色多边形: 各维度得分(0-100), 面积越大表现越好
- 各顶点标注具体分值
- 中心标题: 综合得分 {overall}/100
## 数据来源
- step1: 己方/敌方编队位置和信息
- step2: 敌方威胁评估和SAM统计
- step3: 航渡航线、转换点、终点
- step4: 攻击阵位和轴信息
- step5: 弹种分配、费用、战斗部总量
- step7: 导弹航线、TOT同步、飞行时间
- step8: 萨尔沃推演结果(损失/存活/效率)
"""
    mechanism = f"""# 步骤9: 综合战场态势全景 — 运行机理文档
## 算法
### 9维综合评估模型
```
综合得分 = Σ(各维度得分) / 9
```
### 各维度评分公式
```
1. 多轴展开  = min(100, min_axis_separation / 120 × 100)
   当前: 轴间最小夹角/{120}° × 100 = {scores.get('多轴展开', 0)}
2. 饱和度    = min(100, avg_saturation_ratio × 50)
   当前: 平均饱和比 × 50 = {scores.get('饱和度', 0)}
3. TOT同步   = max(0, 100 - max_arrival_error × 10)
   当前: 100 - {sync_metrics.get('max_arrival_error_s', 0):.1f} × 10 = {scores.get('TOT同步', 0)}
4. 毁伤比    = B_lost / (B_lost + B_remaining) × 100
   当前: {b_lost:.0f}/({b_lost:.0f}+{b_remaining:.0f}) × 100 = {scores.get('毁伤比', 0)}
5. 己方生存  = A_remaining / (A_remaining + A_lost) × 100
   当前: {scores.get('己方生存', 0)}
6. 弹药效率  = min(100, missile_efficiency × 300)
   当前: {scores.get('弹药效率', 0)}
7. 打击时间  = max(0, 100 - (transit_h + T_impact/3600) × 10)
   当前: 100 - ({transit_time:.1f} + {t_impact/3600:.2f}) × 10 = {scores.get('打击时间', 0)}
8. 毁伤效果  = min(100, total_warhead / Σ(staying_power) × 20)
   当前: {scores.get('毁伤效果', 0)}
9. 经济消耗  = min(100, 650000 / total_cost × 50)
   当前: 650000/{max(total_cost, 1):.0f} × 50 = {scores.get('经济消耗', 0)}
```
## 计算流程
1. 读取步骤1-8全部输出数据
2. 提取关键指标: 舰艇存活、导弹数、TOT、饱和比、费用等
3. 绘制综合态势图: 叠加己方编队→航渡→展开→导弹航线→敌舰毁伤
4. 计算9维评分 → 综合得分 {overall}/100
5. 绘制雷达图展示各维度表现
6. 标注比例尺和指北针
## 引擎函数
- `km_to_deg_lon(km, lat)` → km转经度偏移(射程圈, 比例尺)
- `draw_arrow(ax, ...)` → 绘制方向箭头
- `load_step_data(session_dir, STEP_DIR)` → 读取各步骤输出数据
## 可调参数说明
| 参数 | 当前值 | 含义 | 调整建议 |
|------|--------|------|----------|
| 无决策参数 | — | 本步骤纯汇总 | 通过调整前8步参数影响结果 |
| 评分权重 | 均等1/9 | 各维度等权 | 可修改代码加权 |
"""
    best_dim = max(scores, key=scores.get)
    worst_dim = min(scores, key=scores.get)
    summary = f"""# 步骤9: 综合战场态势全景 — 摘要
## 本阶段任务
汇总步骤1-8的全部作战数据，绘制综合战场态势全景图和9维评估雷达图，给出整体作战效能评分。
## 核心结论
- **作战结果: {outcome}**
- 己方 **{n_own_ships}** 舰（损失{a_lost:.0f}）vs 敌方 **{n_enemy_ships}** 舰（损失{b_lost:.0f}）
- 投入导弹 **{total_missiles_n}** 发，{n_routes}条航线，{n_axes}个攻击轴
- TOT同时到达: T+{t_impact:.0f}秒，航渡{transit_dist:.0f}km/{transit_time:.1f}h
- 总费用: **{total_cost:.0f}万美元**
- **综合评分: {overall}/100**
## 9维评估得分
| 维度 | 得分 | 评价 |
|------|------|------|
""" + "\n".join(
        f"| {dim} | **{score}**/100 | {'★ 最佳' if dim == best_dim else '▼ 最弱' if dim == worst_dim else '—'} |"
        for dim, score in scores.items()
    ) + f"""
- 最强维度: **{best_dim}**（{scores[best_dim]}分）
- 最弱维度: **{worst_dim}**（{scores[worst_dim]}分）— 建议优化方向
## 全链路回顾
1. **态势感知** → 获取敌我{n_own_ships}v{n_enemy_ships}态势
2. **威胁评估** → 确定打击优先级
3. **航渡规划** → {transit_dist:.0f}km航渡路线
4. **阵型展开** → {n_axes}轴攻击阵型
5. **武器分配** → {total_missiles_n}发多弹种组合
6. **3D弹道** → 多弹道协同可视化
7. **航线TOT** → {n_routes}条航线同步到达
8. **萨尔沃推演** → {outcome}
9. **综合评估** → {overall}/100分
## 总结建议
{'总体表现优秀，各维度均衡发展。' if overall >= 80 else '总体表现良好，建议重点优化' + worst_dim + '维度以提升整体效能。' if overall >= 60 else '存在较大优化空间，建议调整前序步骤参数（如增加攻击轴数、优化弹种组合、提高航速）以改善整体评分。'}
"""
    return save_step_output(session_dir, STEP9_DIR, data, fig, explain, mechanism, summary)
