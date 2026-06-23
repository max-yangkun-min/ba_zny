"""步骤3: 航渡机动规划 — 读step1数据，只传决策参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from _common.engines.naval_formation import haversine_km, geo_bearing, offset_position, km_to_deg_lon
from _common.engines.plot_utils import draw_arrow
from scripts._helpers import load_step_data, save_step_output, _geo_plot_setup, create_geo_axes
from scripts.consts import STEP1_DIR, STEP3_DIR
async def plan_transit(session_dir: str, params: dict = None) -> dict:
    """步骤3: 航渡机动规划，从当前位置到导弹射程圈边缘。
    调用前必须先用 Ask Human Question 询问用户选择射程和航速。
    Args:
        params:
            strike_range_km — 导弹射程(km), 200或400, 默认200
            transit_speed_kts — 编队航速(节), 18/25/30, 默认25
            conversion_offset_km — 阵型转换提前距离(km), 默认50
    Example:
        params={"strike_range_km": 400, "transit_speed_kts": 25}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    own_ships = sit.get("own_fleet", {}).get("ships", [])
    own_ctr = sit.get("own_fleet", {}).get("center", [110, 18])
    enemy_ctr = sit.get("enemy_fleet", {}).get("center", [113, 16.5])
    p = params or {}
    strike_range = p.get("strike_range_km", 200)
    speed_kts = p.get("transit_speed_kts", 25)
    conv_offset = p.get("conversion_offset_km", 50)
    total_dist = haversine_km(own_ctr[0], own_ctr[1], enemy_ctr[0], enemy_ctr[1])
    brng = geo_bearing(own_ctr[0], own_ctr[1], enemy_ctr[0], enemy_ctr[1])
    rev_brng = (brng + 180) % 360
    # Transit end = strike range from enemy, toward us
    te_lon, te_lat = offset_position(enemy_ctr[0], enemy_ctr[1], rev_brng, strike_range)
    transit_dist = haversine_km(own_ctr[0], own_ctr[1], te_lon, te_lat)
    # Conversion point = conv_offset before transit end
    cp_lon, cp_lat = offset_position(te_lon, te_lat, rev_brng, conv_offset)
    conv_dist = haversine_km(own_ctr[0], own_ctr[1], cp_lon, cp_lat)
    speed_kmh = speed_kts * 1.852
    transit_time = transit_dist / max(speed_kmh, 1)
    conv_time = conv_dist / max(speed_kmh, 1)
    # ── Plot ──
    fig, ax = create_geo_axes(figsize=(12, 10))
    _geo_plot_setup(ax, f"航渡机动规划 — {transit_dist:.0f}km {transit_time:.1f}h")
    for s in own_ships:
        ax.scatter(s["lon"], s["lat"], marker="s", s=100, c="#3498DB",
                   edgecolors="black", linewidths=0.5, zorder=5)
    # Transit route (solid blue)
    ax.plot([own_ctr[0], cp_lon, te_lon], [own_ctr[1], cp_lat, te_lat],
            color="#2471A3", linewidth=3.5, linestyle="-", alpha=0.8, zorder=3)
    draw_arrow(ax, own_ctr[0], own_ctr[1], te_lon, te_lat, color="#2471A3", linewidth=2.5, style="-|>")
    ax.scatter(cp_lon, cp_lat, marker="o", s=300, facecolors="none",
               edgecolors="#E67E22", linewidths=3, zorder=8)
    ax.annotate("阵型转换点", (cp_lon, cp_lat), textcoords="offset points",
                xytext=(10, 10), fontsize=10, color="#E67E22", fontweight="bold")
    ax.scatter(te_lon, te_lat, marker="D", s=120, c="#2ECC71",
               edgecolors="black", linewidths=1, zorder=6)
    ax.annotate(f"航渡终点\n距敌{strike_range}km", (te_lon, te_lat),
                textcoords="offset points", xytext=(10, -20), fontsize=9, color="#2ECC71")
    ax.scatter(enemy_ctr[0], enemy_ctr[1], marker="X", s=200, c="red", zorder=6)
    ax.annotate("敌方", (enemy_ctr[0], enemy_ctr[1]), textcoords="offset points",
                xytext=(8, 8), fontsize=10, color="red", fontweight="bold")
    # Strike range circle
    deg_r = km_to_deg_lon(strike_range, enemy_ctr[1])
    rc = plt.Circle(enemy_ctr, deg_r, fill=False, linestyle="--", color="gray", alpha=0.4,
                    transform=ax.transData)
    ax.add_patch(rc)
    mid_lon = (own_ctr[0] + te_lon) / 2
    mid_lat = (own_ctr[1] + te_lat) / 2
    ax.text(mid_lon, mid_lat + 0.1, f"航渡{transit_dist:.0f}km\n{transit_time:.1f}h@{speed_kts}kts",
            fontsize=10, ha="center", color="#2471A3",
            bbox=dict(boxstyle="round", facecolor="white", alpha=0.8))
    all_lon = [s["lon"] for s in own_ships] + [enemy_ctr[0], te_lon, cp_lon]
    all_lat = [s["lat"] for s in own_ships] + [enemy_ctr[1], te_lat, cp_lat]
    m = 0.5
    ax.set_extent([min(all_lon) - m, max(all_lon) + m,
                   min(all_lat) - m, max(all_lat) + m])
    # ── Save ──
    data = {
        "transit_start": list(own_ctr), "transit_end": [te_lon, te_lat],
        "conversion_point": [cp_lon, cp_lat],
        "transit_dist_km": round(transit_dist, 1), "transit_time_h": round(transit_time, 2),
        "bearing_deg": round(brng, 1), "strike_range_km": strike_range, "transit_speed_kts": speed_kts,
    }
    explain = f"""# 步骤3: 航渡机动规划 — 解释文档
## 计算结果
- **航渡距离**: {transit_dist:.1f}km (从编队当前位置到导弹射程圈边缘)
- **预计时间**: {transit_time:.1f}小时 (航速{speed_kts}节={speed_kmh:.0f}km/h)
- **航渡方位**: {brng:.1f}° (从己方中心指向敌方中心)
- **反方向方位**: {rev_brng:.1f}° (从敌方中心指向己方)
- **出发点**: ({own_ctr[0]:.2f}°E, {own_ctr[1]:.2f}°N) — 己方编队中心
- **阵型转换点**: ({cp_lon:.2f}°E, {cp_lat:.2f}°N) — 距航渡终点{conv_offset}km处
- **阵型转换距离**: {conv_dist:.1f}km (从出发点到转换点)
- **阵型转换时间**: {conv_time:.1f}小时
- **航渡终点**: ({te_lon:.2f}°E, {te_lat:.2f}°N) — 导弹射程圈上
- **总距离**(己方→敌方): {total_dist:.0f}km
- **射程余量**: {strike_range}km (航渡终点正好在射程圈上)
## 图表说明
- 蓝色方块: 己方舰艇当前位置
- 深蓝实线: 航渡航线 (出发点→转换点→终点)
- 深蓝箭头: 航渡方向指示
- 橙色空心圆: 阵型转换点 (航渡终点前{conv_offset}km处, 在此从巡航队形转攻击队形)
- 绿色菱形: 航渡终点 (射程圈上), 标注距敌{strike_range}km
- 红色大叉: 敌方编队中心
- 灰色虚线圆: 导弹射程{strike_range}km
- 中间标注: 航渡距离和预计时间
## 决策参数
- strike_range_km = {strike_range} (可调: 200=YJ-18射程, 400=YJ-21远程)
- transit_speed_kts = {speed_kts} (可调: 18=隐蔽低速, 25=标准巡航, 30=急速接敌)
- conversion_offset_km = {conv_offset} (阵型转换提前距离, 越大越从容准备)
## 数据来源
- 己方编队中心: step1_situation/data.json → own_fleet.center
- 己方舰艇位置: step1_situation/data.json → own_fleet.ships
- 敌方编队中心: step1_situation/data.json → enemy_fleet.center
"""
    mechanism = f"""# 步骤3: 航渡机动规划 — 运行机理文档
## 数学模型
### 距离计算 (Haversine公式)
```
a = sin²(Δlat/2) + cos(lat1)·cos(lat2)·sin²(Δlon/2)
d = 2R·asin(√a)    R=6371km
```
### 方位角计算
```
θ = atan2(sin(Δlon)·cos(lat2), cos(lat1)·sin(lat2) - sin(lat1)·cos(lat2)·cos(Δlon))
bearing = (θ × 180/π + 360) % 360
```
### 航渡终点计算
```
reverse_bearing = (bearing + 180) % 360 = {rev_brng:.1f}°
transit_end = offset_position(enemy_center, reverse_bearing, strike_range)
即: 从敌方中心沿反方向偏移 {strike_range}km → ({te_lon:.2f}°E, {te_lat:.2f}°N)
```
### 阵型转换点
```
conversion_point = offset_position(transit_end, reverse_bearing, conversion_offset)
即: 从航渡终点再往回偏移 {conv_offset}km → ({cp_lon:.2f}°E, {cp_lat:.2f}°N)
```
### 时间计算
```
speed_kmh = speed_kts × 1.852 = {speed_kts} × 1.852 = {speed_kmh:.1f} km/h
transit_time = transit_dist / speed_kmh = {transit_dist:.1f} / {speed_kmh:.1f} = {transit_time:.2f}h
```
## 计算流程
1. 读取步骤1的己方中心({own_ctr[0]:.2f}, {own_ctr[1]:.2f})和敌方中心({enemy_ctr[0]}, {enemy_ctr[1]})
2. Haversine计算总距离 → {total_dist:.0f}km
3. geo_bearing计算方位角 → {brng:.1f}°
4. 反方向 = (方位角+180)%360 → {rev_brng:.1f}°
5. 反方向偏移strike_range({strike_range}km) → 航渡终点({te_lon:.2f}, {te_lat:.2f})
6. 再偏移conversion_offset({conv_offset}km) → 阵型转换点({cp_lon:.2f}, {cp_lat:.2f})
7. 计算航渡距离 = haversine(出发点, 终点) → {transit_dist:.1f}km
8. 时间 = 距离 / 速度 → {transit_time:.2f}h
## 引擎函数
- `haversine_km(lon1, lat1, lon2, lat2)` → 两点球面距离(km)
- `geo_bearing(lon1, lat1, lon2, lat2)` → 大圆方位角(度)
- `offset_position(lon, lat, bearing, distance)` → 沿方位偏移后新坐标
- `km_to_deg_lon(km, lat)` → km转经度偏移(用于绘制射程圈)
- `draw_arrow(ax, ...)` → 绘制方向箭头
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| strike_range_km | 200 | 导弹射程 | YJ-21可设400, YJ-83设150 |
| transit_speed_kts | 25 | 编队航速(节) | 急速30, 隐蔽18 |
| conversion_offset_km | 50 | 阵型转换提前距离 | 越大越从容, 建议30-80 |
"""
    summary = f"""# 步骤3: 航渡机动规划 — 摘要
## 本阶段任务
规划编队从当前位置向敌方接近的航渡路线，确定阵型转换点和航渡终点（导弹射程圈边缘）。
## 核心结论
- 航渡距离 **{transit_dist:.1f}km**，预计耗时 **{transit_time:.1f}小时**（航速{speed_kts}节）
- 航渡方位 **{brng:.1f}°**，从己方中心直指敌方
- 阵型转换点距航渡终点 **{conv_offset}km**，在此从巡航队形转攻击队形
- 航渡终点正好位于导弹射程圈上（距敌 **{strike_range}km**）
## 关键航路点
| 航路点 | 经度 | 纬度 | 说明 |
|--------|------|------|------|
| 出发点 | {own_ctr[0]:.2f}°E | {own_ctr[1]:.2f}°N | 己方编队中心 |
| 阵型转换点 | {cp_lon:.2f}°E | {cp_lat:.2f}°N | 距终点{conv_offset}km |
| 航渡终点 | {te_lon:.2f}°E | {te_lat:.2f}°N | 射程圈边缘 |
| 敌方中心 | {enemy_ctr[0]:.2f}°E | {enemy_ctr[1]:.2f}°N | 目标位置 |
## 后续衔接
步骤4（阵型展开）将读取航渡终点坐标，将编队整体平移至该位置后展开为多轴攻击阵型。
"""
    return save_step_output(session_dir, STEP3_DIR, data, fig, explain, mechanism, summary)
