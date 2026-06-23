"""步骤7: 导弹航线+TOT同步 — 读step1+step4+step5数据，只传决策参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from _common.engines.missile_types import MISSILE_CATALOG
from _common.engines.missile_route import plan_missile_routes, calc_tot_synchronization
from scripts._helpers import load_step_data, save_step_output, AXIS_COLORS, _geo_plot_setup, create_geo_axes
from scripts.consts import STEP1_DIR, STEP4_DIR, STEP5_DIR, STEP7_DIR
async def plan_routes_and_tot(session_dir: str, params: dict = None) -> dict:
    """步骤7: 导弹航线规划 + TOT同步发射时刻表。
    Args:
        params: terminal_range_km — 末端转换距离(km), 默认40
    Example:
        params={"terminal_range_km": 40}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    deploy = load_step_data(session_dir, STEP4_DIR)
    weapon = load_step_data(session_dir, STEP5_DIR)
    p = params or {}
    enemy_center = sit.get("enemy_fleet", {}).get("center", [113, 16.5])
    pos_list = deploy.get("attack_positions", [])
    target_pos = (enemy_center[0], enemy_center[1])
    mp = p
    # Build ship->{type:count} from assignment
    ship_type_counts = {}
    for a in weapon.get("assignments", []):
        for af in a.get("assigned_from", []):
            sid = af.get("ship", "")
            mt = af.get("missile_type", "YJ-18")
            cnt = af.get("missiles", 1)
            ship_type_counts.setdefault(sid, {})[mt] = ship_type_counts.get(sid, {}).get(mt, 0) + cnt
    # Generate routes per missile type
    all_routes = []
    for launcher in pos_list:
        lid = launcher.get("id", "")
        tc = ship_type_counts.get(lid, {"YJ-18": launcher.get("assigned_missiles", launcher.get("missiles", 8))})
        for mtype, count in tc.items():
            cat = MISSILE_CATALOG.get(mtype, MISSILE_CATALOG["YJ-18"])
            typed = dict(launcher)
            typed["missiles"] = count
            typed["assigned_missiles"] = count
            routes = plan_missile_routes([typed], target_pos,
                                         cat["cruise_speed_mps"], cat["terminal_speed_mps"],
                                         mp.get("terminal_range_km", 40))
            for r in routes["routes"]:
                r["missile_type"] = mtype
                r["trajectory_type"] = cat["trajectory"]
                all_routes.append(r)
    if not all_routes:
        routes_result = plan_missile_routes(pos_list, target_pos,
                                            mp.get("cruise_speed_mps", 260), mp.get("terminal_speed_mps", 860))
        all_routes = routes_result["routes"]
        for r in all_routes:
            r["missile_type"] = "YJ-18"
            r["trajectory_type"] = "low"
    ft = [r["total_flight_time_s"] for r in all_routes]
    route_result = {"routes": all_routes, "route_summary": {
        "total_routes": len(all_routes),
        "min_flight_time_s": min(ft) if ft else 0, "max_flight_time_s": max(ft) if ft else 0,
        "avg_flight_time_s": sum(ft)/len(ft) if ft else 0, "spread_s": (max(ft)-min(ft)) if ft else 0}}
    tot_result = calc_tot_synchronization(all_routes)
    # ── Plot ──
    TRAJ_COLORS = {"high": "#E74C3C", "low": "#3498DB", "mid": "#2ECC71"}
    AXIS_LS = {1: "-", 2: "--", 3: ":", 4: "-."}
    from matplotlib.gridspec import GridSpec
    fig = plt.figure(figsize=(16, 18))
    gs = GridSpec(2, 1, height_ratios=[1.2, 1], figure=fig)
    _, ax_top = create_geo_axes(fig=fig, subplot_spec=gs[0, 0])
    ax_bot = fig.add_subplot(gs[1, 0])
    _geo_plot_setup(ax_top, f'导弹航线(多弹道) — {route_result["route_summary"]["total_routes"]}枚')
    ships_plotted = set()
    for route in all_routes:
        axis = route.get("axis", 1)
        tt = route.get("trajectory_type", "low")
        color = TRAJ_COLORS.get(tt, "#999")
        ls = AXIS_LS.get(axis, "-")
        wps = route["waypoints"]
        lons = [wp["lon"] for wp in wps]
        lats = [wp["lat"] for wp in wps]
        ax_top.plot(lons[:3], lats[:3], color=color, linewidth=0.8, linestyle=ls, alpha=0.5)
        ax_top.plot(lons[2:], lats[2:], color=color, linewidth=2.5, linestyle=ls, alpha=0.8)
        ship = route["source_ship"]
        if ship not in ships_plotted:
            ax_top.scatter(lons[0], lats[0], marker="o", s=80, c=color, edgecolors="black",
                           linewidths=0.5, zorder=5)
            ax_top.annotate(ship, (lons[0], lats[0]), textcoords="offset points",
                            xytext=(5, 5), fontsize=7, color=color)
            ships_plotted.add(ship)
    ax_top.scatter(target_pos[0], target_pos[1], marker="X", s=300, c="red", zorder=6)
    ax_top.annotate("目标", (target_pos[0], target_pos[1]), textcoords="offset points",
                    xytext=(8, 8), fontsize=11, color="red", fontweight="bold")
    # Gantt
    t_impact = tot_result["t_impact_s"]
    schedule = tot_result["schedule"]
    for i, item in enumerate(schedule):
        ai = item.get("axis", 1) - 1
        c = AXIS_COLORS[ai % len(AXIS_COLORS)]
        if item["launch_delay_s"] > 0:
            ax_bot.barh(i, item["launch_delay_s"], left=0, color="lightgray", height=0.6)
        ax_bot.barh(i, item["flight_time_s"], left=item["launch_time_s"], color=c,
                    edgecolor="black", linewidth=0.5, height=0.6, alpha=0.7)
        ax_bot.text(item["launch_time_s"] + item["flight_time_s"]/2, i,
                    f'{item["flight_time_s"]:.0f}s', ha="center", va="center", fontsize=8, color="white")
    ax_bot.axvline(t_impact, color="green", linewidth=4, alpha=0.8, label=f'同时到达 T+{t_impact:.0f}s')
    ax_bot.set_yticks(range(len(schedule)))
    ax_bot.set_yticklabels([f'{s["ship"]}({s["missiles"]}发)' for s in schedule], fontsize=9)
    ax_bot.set_xlabel("时间 (秒)")
    ax_bot.set_title("TOT时间同步甘特图", fontsize=14, fontweight="bold")
    ax_bot.legend(loc="upper left")
    fig.tight_layout()
    # ── Save ──
    combined = {**route_result, **tot_result}
    sm = tot_result["sync_metrics"]
    rs = route_result["route_summary"]
    terminal_range = mp.get("terminal_range_km", 40)
    schedule_detail = "\n".join(
        f"- **{item['ship']}** ({item['missiles']}发): "
        f"发射延迟{item['launch_delay_s']:.0f}s, "
        f"发射时刻T+{item['launch_time_s']:.0f}s, "
        f"飞行{item['flight_time_s']:.0f}s, "
        f"到达T+{item['launch_time_s']+item['flight_time_s']:.0f}s"
        for item in schedule
    )
    explain = f"""# 步骤7: 导弹航线+TOT同步 — 解释文档
## 计算结果
- **总航线数**: {rs['total_routes']}条
- **最短飞行时间**: {rs['min_flight_time_s']:.0f}秒 ({rs['min_flight_time_s']/60:.1f}分钟)
- **最长飞行时间**: {rs['max_flight_time_s']:.0f}秒 ({rs['max_flight_time_s']/60:.1f}分钟)
- **平均飞行时间**: {rs['avg_flight_time_s']:.0f}秒
- **时间差**: {rs['spread_s']:.0f}秒 (最长-最短)
- **TOT同时到达时刻**: T+{t_impact:.0f}秒 (从最先发射算起)
- **发射窗口**: {sm['launch_window_s']:.0f}秒 (最先与最后发射时间差)
- **最大到达误差**: {sm.get('max_arrival_error_s', 0):.1f}秒
- **总导弹数**: {sm.get('total_missiles', 0)}发
- **末端转换距离**: {terminal_range}km
- **目标位置**: ({target_pos[0]:.4f}°E, {target_pos[1]:.4f}°N)
### 各舰发射时刻表
{schedule_detail}
## 图表说明
### 上图: 导弹航线图
- 红色线(实线): 高弹道航线 (YJ-21)
- 蓝色线(实线/虚线): 掠海航线 (YJ-18)
- 绿色线: 中弹道航线 (YJ-83)
- 线型区分攻击轴: 实线=轴1, 虚线=轴2, 点线=轴3, 点划线=轴4
- 细线段: 巡航段(发射→转换点)
- 粗线段: 末端攻击段(转换点→目标)
- 圆点: 发射点(各攻击阵位)
- 红色叉: 目标位置
### 下图: TOT甘特图
- 灰色段: 发射延迟(等待时间)
- 彩色段: 飞行时间(按轴着色)
- 绿色竖线: TOT同时到达时刻 T+{t_impact:.0f}s
- 所有导弹的彩色段右端对齐在绿色线上 → 同时到达
## 决策参数
- terminal_range_km = {terminal_range} (末端转换距离, 从巡航段转入末端攻击)
## 数据来源
- 敌方位置: step1_situation/data.json → enemy_fleet.center
- 攻击阵位: step4_deployment/data.json → attack_positions[]
- 弹种分配: step5_weapons/data.json → assignments[].assigned_from[]
"""
    mechanism = f"""# 步骤7: 导弹航线+TOT同步 — 运行机理文档
## 数学模型
### 航线生成 (plan_missile_routes)
```
对每枚导弹:
  1. 发射点: 攻击阵位坐标
  2. 巡航航线: 发射点 → 偏移航路点(避免直线预测) → 末端转换点
  3. 末端转换点: 距目标 {terminal_range}km 处
  4. 末端航线: 转换点 → 目标
```
### 飞行时间计算
```
cruise_dist = haversine(发射点 → 转换点)
terminal_dist = haversine(转换点 → 目标) = {terminal_range}km
cruise_time = cruise_dist / cruise_speed
terminal_time = terminal_dist / terminal_speed
total_time = cruise_time + terminal_time
```
### TOT同步算法 (calc_tot_synchronization)
```
T_impact = max(flight_time_i)   对所有导弹
对每枚导弹:
  launch_delay_i = T_impact - flight_time_i
  launch_time_i  = launch_delay_i
  arrival_time_i = launch_time_i + flight_time_i = T_impact
```
核心思想: 飞行时间长的先发, 飞行时间短的后发, 确保同时到达
### 各弹种速度参数
```
YJ-21: 巡航 ~1200m/s, 末端 ~2000m/s (高超音速)
YJ-18: 巡航 ~260m/s,  末端 ~860m/s  (亚超结合)
YJ-83: 巡航 ~260m/s,  末端 ~310m/s  (亚音速)
```
## 计算流程
1. 读取步骤1的敌方中心 → 目标坐标
2. 读取步骤4的攻击阵位 → 各舰发射位置
3. 读取步骤5的弹种分配 → 每舰每弹种数量
4. 按弹种分组, 对每组调用 plan_missile_routes()
5. 合并所有航线 → {rs['total_routes']}条
6. 调用 calc_tot_synchronization() → 计算发射时刻表
7. T_impact = {t_impact:.0f}s, 发射窗口 = {sm['launch_window_s']:.0f}s
## 引擎函数
- `plan_missile_routes(launchers, target, cruise_spd, terminal_spd, terminal_range)` → 航线生成
- `calc_tot_synchronization(routes)` → TOT同步计算
- `MISSILE_CATALOG[type]` → 弹种速度参数
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| terminal_range_km | 40 | 末端转换距离 | 越小末端段越短, 越大越安全 |
"""
    summary = f"""# 步骤7: 导弹航线+TOT同步 — 摘要
## 本阶段任务
为每枚导弹规划具体飞行航线（巡航段+末端攻击段），并通过TOT（Time-on-Target）算法计算各舰发射时刻，确保所有导弹同时到达目标。
## 核心结论
- 共规划 **{rs['total_routes']}** 条导弹航线
- 飞行时间范围: **{rs['min_flight_time_s']:.0f}~{rs['max_flight_time_s']:.0f}秒**（差值{rs['spread_s']:.0f}秒）
- TOT同时到达时刻: **T+{t_impact:.0f}秒**（约{t_impact/60:.1f}分钟）
- 发射窗口: **{sm['launch_window_s']:.0f}秒**（最先与最后发射的时间差）
- 最大到达误差: **{sm.get('max_arrival_error_s', 0):.1f}秒**（所有导弹几乎同时命中）
## 发射时刻表
| 舰艇 | 导弹数 | 发射延迟 | 飞行时间 | 到达时刻 |
|------|--------|---------|---------|---------|
""" + "\n".join(
        f"| {item['ship']} | {item['missiles']}发 "
        f"| {item['launch_delay_s']:.0f}s | {item['flight_time_s']:.0f}s "
        f"| T+{item['launch_time_s']+item['flight_time_s']:.0f}s |"
        for item in schedule
    ) + """
## 后续衔接
步骤8（萨尔沃推演）将在此基础上模拟攻防对抗过程，步骤9读取航线数据绘制综合全景图。
"""
    return save_step_output(session_dir, STEP7_DIR, combined, fig, explain, mechanism, summary)
