"""步骤4: 攻击阵型展开 — 读step1+step3数据，只传决策参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from _common.engines.naval_formation import build_strike_formation, km_to_deg_lon
from _common.engines.plot_utils import draw_arrow
from scripts._helpers import load_step_data, save_step_output, AXIS_COLORS, _geo_plot_setup, create_geo_axes
from scripts.consts import STEP1_DIR, STEP3_DIR, STEP4_DIR
# ── 展开级别定义 ──
DEPLOYMENT_LEVELS = {
    1: {"name": "集中突击", "sector_angle_deg": 30,  "description": "快速打击，展开时间短，饱和度低"},
    2: {"name": "标准钳形", "sector_angle_deg": 60,  "description": "平衡展开时间和饱和效果"},
    3: {"name": "宽正面",   "sector_angle_deg": 90,  "description": "较好饱和效果，展开时间中等"},
    4: {"name": "大角度包抄", "sector_angle_deg": 120, "description": "最大饱和，敌方难以兼顾，但展开慢"},
}
async def plan_strike_deployment(session_dir: str, plan: dict = None) -> dict:
    """步骤4: 攻击阵型展开，从航渡终点展开为多轴攻击阵位。
    调用前必须先用 Ask Human Question 询问用户选择阵型、轴数和展开级别。
    Args:
        plan:
            formation_type — pincer(钳形)/fan(扇形)/encirclement(包围), 默认pincer
            num_axes — 攻击轴数 2/3/4, 默认3
            deployment_level — 展开级别 1-4(30°/60°/90°/120°), 默认2
            strike_range_km — 导弹射程(km)
    Example:
        plan={"formation_type": "pincer", "num_axes": 3, "deployment_level": 2}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    transit = load_step_data(session_dir, STEP3_DIR)
    ships = [dict(s) for s in sit.get("own_fleet", {}).get("ships", [])]
    target = tuple(sit.get("enemy_fleet", {}).get("center", [113, 16.5]))
    transit_end = transit.get("transit_end", None)
    if transit_end:
        old_clon = sum(s["lon"] for s in ships) / max(len(ships), 1)
        old_clat = sum(s["lat"] for s in ships) / max(len(ships), 1)
        for s in ships:
            s["lon"] = s["lon"] + (transit_end[0] - old_clon)
            s["lat"] = s["lat"] + (transit_end[1] - old_clat)
    p = plan or {}
    # 展开级别 → 角度
    level = p.get("deployment_level", 2)
    level_info = DEPLOYMENT_LEVELS.get(level, DEPLOYMENT_LEVELS[2])
    sector_angle = level_info["sector_angle_deg"]
    result = build_strike_formation(
        ships, target, p.get("formation_type", "pincer"),
        p.get("num_axes", 3), p.get("strike_range_km", 200), sector_angle)
    # 把级别信息写入结果
    result["deployment_level"] = {"level": level, **level_info}
    # ── Plot ──
    fig, ax = create_geo_axes(figsize=(12, 10))
    metrics = result["formation_metrics"]
    _geo_plot_setup(ax, f'攻击阵型展开 — {metrics["formation_type"]} {metrics["num_axes"]}轴 '
                       f'Lv{level}({level_info["name"]},{sector_angle}°)')
    # 航渡终点标记(和图3对齐)
    if transit_end:
        ax.scatter(transit_end[0], transit_end[1], marker="D", s=120, c="#2ECC71",
                   edgecolors="black", linewidths=1, zorder=4)
        ax.annotate("航渡终点", (transit_end[0], transit_end[1]),
                    textcoords="offset points", xytext=(8, -15), fontsize=8, color="#2ECC71")
    for ap in result["attack_positions"]:
        ai = ap["axis"] - 1
        c = AXIS_COLORS[ai % len(AXIS_COLORS)]
        # 巡航位置用蓝色方块(和图3统一)
        ax.scatter(ap["cruise_lon"], ap["cruise_lat"], marker="s", s=80, c="#3498DB",
                   edgecolors="navy", linewidths=0.5, alpha=0.5, zorder=4)
        # 攻击阵位用彩色三角
        ax.scatter(ap["attack_lon"], ap["attack_lat"], marker="^", s=150, c=c,
                   edgecolors="black", linewidths=0.8, zorder=5)
        ax.annotate(f'{ap["id"]}(轴{ap["axis"]})', (ap["attack_lon"], ap["attack_lat"]),
                    textcoords="offset points", xytext=(5, 5), fontsize=7, color=c)
        draw_arrow(ax, ap["cruise_lon"], ap["cruise_lat"], ap["attack_lon"], ap["attack_lat"],
                   color=c, linewidth=1, style="->")
    ax.scatter(target[0], target[1], marker="X", s=300, c="red", edgecolors="darkred",
               linewidths=1.5, zorder=6)
    ax.annotate("敌编队", (target[0], target[1]), textcoords="offset points",
                xytext=(8, 8), fontsize=11, color="red", fontweight="bold")
    deg_r = km_to_deg_lon(p.get("strike_range_km", 200), target[1])
    rc = plt.Circle(target, deg_r, fill=False, linestyle="--", color="gray", alpha=0.4,
                    transform=ax.transData)
    ax.add_patch(rc)
    all_lon = [ap["cruise_lon"] for ap in result["attack_positions"]] + \
              [ap["attack_lon"] for ap in result["attack_positions"]] + [target[0]]
    all_lat = [ap["cruise_lat"] for ap in result["attack_positions"]] + \
              [ap["attack_lat"] for ap in result["attack_positions"]] + [target[1]]
    m = 0.5
    ax.set_extent([min(all_lon) - m, max(all_lon) + m,
                   min(all_lat) - m, max(all_lat) + m])
    handles = [mpatches.Patch(color=AXIS_COLORS[i], label=f'轴{ax_info["axis_id"]}({ax_info["bearing_deg"]:.0f}°)')
               for i, ax_info in enumerate(result["axes"])]
    ax.legend(handles=handles, loc="upper left")
    # ── Save ──
    num_axes = metrics["num_axes"]
    formation_type = metrics["formation_type"]
    n_positions = len(result["attack_positions"])
    axes_summary = "; ".join(f'轴{ax["axis_id"]}={ax["bearing_deg"]:.0f}°({len(ax["ships"])}舰)' for ax in result["axes"])
    strike_r = p.get("strike_range_km", 200)
    positions_detail = "\n".join(
        f"- **{ap['id']}** → 轴{ap['axis']}: "
        f"巡航位({ap['cruise_lon']:.3f}°E, {ap['cruise_lat']:.3f}°N) → "
        f"攻击位({ap['attack_lon']:.3f}°E, {ap['attack_lat']:.3f}°N)"
        for ap in result["attack_positions"]
    )
    levels_detail = "\n".join(
        f"| {lv} | {info['name']} | {info['sector_angle_deg']}° | {info['description']} |"
        + (" ← 当前" if lv == level else "")
        for lv, info in DEPLOYMENT_LEVELS.items()
    )
    explain = f"""# 步骤4: 攻击阵型展开 — 解释文档
## 计算结果
- **阵型类型**: {formation_type}
- **攻击轴数**: {num_axes}轴
- **展开阵位数**: {n_positions}个
- **各轴配置**: {axes_summary}
- **导弹射程**: {strike_r}km
- **最小轴间夹角**: {metrics.get('min_axis_separation_deg', 0):.1f}°
- **目标位置**: ({target[0]:.4f}°E, {target[1]:.4f}°N)
### 各舰攻击阵位
{positions_detail}
## 图表说明
- 灰色小圆: 巡航位置(展开前)
- 彩色三角(▲): 攻击阵位(展开后), 颜色区分不同攻击轴
- 彩色箭头: 从巡航位到攻击位的机动方向
- 红色大叉(✕): 敌方编队中心
- 灰色虚线圆: 导弹射程{strike_r}km
- 图例: 各轴编号及方位角
## 决策参数
- formation_type = "{formation_type}" (可选: pincer=钳形, fan=扇形, encirclement=包围)
- num_axes = {num_axes} (攻击轴数, 一般2-4轴)
- deployment_level = {level} ({level_info['name']}, 展开角{sector_angle}°)
- strike_range_km = {strike_r} (导弹射程)
### 展开级别说明
| 级别 | 名称 | 展开角 | 特点 |
|------|------|--------|------|
{levels_detail}
## 数据来源
- 己方舰艇: step1_situation/data.json → own_fleet.ships
- 敌方中心: step1_situation/data.json → enemy_fleet.center
- 航渡终点: step3_transit/data.json → transit_end (舰艇整体平移到此处)
"""
    mechanism = f"""# 步骤4: 攻击阵型展开 — 运行机理文档
## 算法
### 阵型生成 (build_strike_formation)
```
输入: ships[], target, formation_type, num_axes, strike_range
输出: attack_positions[], axes[]
```
### 钳形(pincer)展开逻辑
```
1. 计算主攻方位: base_bearing = geo_bearing(编队中心 → 目标)
2. 按轴数划分方位扇面: axis_bearing_i = base ± (i × sector/num_axes)
3. 将舰艇分配到各轴 (按轴均分或按型号优化)
4. 每艘舰的攻击位 = offset_position(目标, axis_bearing_i + 180°, strike_range)
5. 横向微调: 同轴多舰横向间隔展开
```
### 舰位平移
```
# 将舰队从当前中心平移到航渡终点
delta_lon = transit_end_lon - old_center_lon
delta_lat = transit_end_lat - old_center_lat
ship_new_lon = ship_lon + delta_lon
ship_new_lat = ship_lat + delta_lat
```
## 计算流程
1. 读取步骤1的己方舰艇列表 + 敌方中心
2. 读取步骤3的航渡终点 → 整体平移舰艇到航渡终点
3. 调用 build_strike_formation() 计算 {num_axes} 个攻击轴
4. 为每艘舰生成 cruise_pos(巡航位) 和 attack_pos(攻击位)
5. 计算各轴间最小夹角 → {metrics.get('min_axis_separation_deg', 0):.1f}°
6. 绘制展开图, 箭头表示机动方向
## 引擎函数
- `build_strike_formation(ships, target, type, axes, range)` → 多轴攻击阵型
- `km_to_deg_lon(km, lat)` → km转经度偏移(射程圈绘制)
- `draw_arrow(ax, ...)` → 绘制机动箭头
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| formation_type | pincer | 阵型类型 | fan=广角覆盖, encirclement=全包围 |
| num_axes | 3 | 攻击轴数 | 2=简单钳形, 4=四面围攻 |
| strike_range_km | 200 | 射程 | 决定攻击阵位距敌距离 |
| sector_angle_deg | 240 | 展开扇面角 | 越大包围面越广, 最大360° |
"""
    summary = f"""# 步骤4: 攻击阵型展开 — 摘要
## 本阶段任务
将编队从航渡终点展开为多轴攻击阵型，使各攻击轴从不同方位同时对敌编队发起打击，实现多轴饱和攻击。
## 核心结论
- 阵型类型: **{formation_type}**，展开级别: **Lv{level}（{level_info['name']}，{sector_angle}°）**
- 共 **{num_axes}** 个攻击轴，分配 **{n_positions}** 个攻击阵位
- 各轴配置: {axes_summary}
- 轴间最小夹角: **{metrics.get('min_axis_separation_deg', 0):.1f}°**（越大敌方越难兼顾防御）
## 攻击轴概览
| 轴号 | 方位角 | 舰艇数 | 说明 |
|------|--------|--------|------|
""" + "\n".join(
        f'| 轴{ax["axis_id"]} | {ax["bearing_deg"]:.0f}° | {len(ax["ships"])}舰 | 从{ax["bearing_deg"]:.0f}°方位发起攻击 |'
        for ax in result["axes"]
    ) + """
## 后续衔接
步骤5（武器分配）将基于攻击阵位确定每舰发射位置，步骤7（航线规划）根据阵位计算导弹飞行航线。
"""
    return save_step_output(session_dir, STEP4_DIR, result, fig, explain, mechanism, summary)
