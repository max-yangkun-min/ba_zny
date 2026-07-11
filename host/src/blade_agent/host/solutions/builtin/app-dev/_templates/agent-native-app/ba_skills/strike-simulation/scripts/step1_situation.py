"""步骤1: 态势感知 — 零参数，结果写入 session_dir/step1_situation/."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
from _common.engines.naval_formation import haversine_km, geo_bearing
from scripts._helpers import _geo_plot_setup, _build_enemy_formation, save_step_output, create_geo_axes
from scripts.consts import STEP1_DIR
from scripts.scenario_data import OWN_FLEET, ENEMY_FLEET
async def acquire_situation(session_dir: str) -> dict:
    """步骤1: 态势感知。零参数获取态势，结果写入 session_dir/step1_situation/data.json。
    后续步骤通过 load_step_data(session_dir, STEP1_DIR) 读取，不需要参数传递。
    Args:
        session_dir: 会话输出目录，所有步骤共享
    输出文件 (session_dir/step1_situation/):
        data.json       — 己方/敌方编队 + 距离方位
        figure.png      — 态势双编队图
        explanation.md   — 解释文档
        mechanism.md    — 运行机理文档
    """
    own_ships = [dict(s) for s in OWN_FLEET["ships"]]
    enemy_center = list(ENEMY_FLEET["center"])
    enemy_ships = _build_enemy_formation(enemy_center, ENEMY_FLEET["ships"])
    own_clon = sum(s["lon"] for s in own_ships) / len(own_ships)
    own_clat = sum(s["lat"] for s in own_ships) / len(own_ships)
    dist_km = haversine_km(own_clon, own_clat, enemy_center[0], enemy_center[1])
    bearing = geo_bearing(own_clon, own_clat, enemy_center[0], enemy_center[1])
    # ── Plot ──
    fig, ax = create_geo_axes(figsize=(12, 10))
    _geo_plot_setup(ax, f"态势感知 — 距离{dist_km:.0f}km 方位{bearing:.0f}°")
    for s in own_ships:
        m = "*" if "055" in s.get("type", "") else "s"
        ax.scatter(s["lon"], s["lat"], marker=m, s=150, c="#3498DB",
                   edgecolors="navy", linewidths=1, zorder=5)
        ax.annotate(s["id"], (s["lon"], s["lat"]), textcoords="offset points",
                    xytext=(5, 5), fontsize=7, color="navy")
    ax.annotate(f"己方编队\n{OWN_FLEET['name']}", (own_clon, own_clat),
                textcoords="offset points", xytext=(-50, -25),
                fontsize=11, color="navy", fontweight="bold",
                bbox=dict(boxstyle="round", facecolor="#D6EAF8", alpha=0.9))
    for es in enemy_ships:
        ax.scatter(es["lon"], es["lat"], marker="v", s=150, c="#E74C3C",
                   edgecolors="darkred", linewidths=1, zorder=5)
        ax.annotate(es["id"], (es["lon"], es["lat"]), textcoords="offset points",
                    xytext=(5, -12), fontsize=7, color="#922B21")
    ax.scatter(enemy_center[0], enemy_center[1], marker="X", s=250, c="red",
               edgecolors="darkred", linewidths=1.5, zorder=6)
    ax.annotate(f"敌编队中心\n{ENEMY_FLEET['name']}", (enemy_center[0], enemy_center[1]),
                textcoords="offset points", xytext=(8, 8),
                fontsize=11, color="#C0392B", fontweight="bold",
                bbox=dict(boxstyle="round", facecolor="#FADBD8", alpha=0.9))
    mid_lon = (own_clon + enemy_center[0]) / 2
    mid_lat = (own_clat + enemy_center[1]) / 2
    ax.plot([own_clon, enemy_center[0]], [own_clat, enemy_center[1]],
            color="gray", linewidth=1, linestyle=":", alpha=0.6)
    ax.text(mid_lon, mid_lat + 0.1, f"{dist_km:.0f}km / {bearing:.0f}°",
            fontsize=10, ha="center", bbox=dict(boxstyle="round", facecolor="white", alpha=0.8))
    all_lon = [s["lon"] for s in own_ships] + [es["lon"] for es in enemy_ships]
    all_lat = [s["lat"] for s in own_ships] + [es["lat"] for es in enemy_ships]
    margin = 0.5
    ax.set_extent([min(all_lon) - margin, max(all_lon) + margin,
                   min(all_lat) - margin, max(all_lat) + margin])
    # ── Save ──
    data = {
        "own_fleet": {
            "name": OWN_FLEET["name"],
            "ships": own_ships,
            "center": [round(own_clon, 4), round(own_clat, 4)],
        },
        "enemy_fleet": {
            "name": ENEMY_FLEET["name"],
            "center": enemy_center,
            "ships": enemy_ships,
        },
        "situation": {
            "distance_km": round(dist_km, 1),
            "bearing_deg": round(bearing, 1),
        },
    }
    own_ships_detail = "\n".join(
        f"- **{s['id']}** ({s['type']}): 位置({s['lon']:.4f}°E, {s['lat']:.4f}°N), 载弹{s['missiles']}发"
        for s in own_ships
    )
    enemy_ships_detail = "\n".join(
        f"- **{es['id']}** ({es['type']}): SAM×{es.get('sam_count', 0)}, 位置({es['lon']:.4f}°E, {es['lat']:.4f}°N)"
        for es in enemy_ships
    )
    explain = f"""# 步骤1: 态势感知 — 解释文档
## 计算结果
- **己方编队**: {OWN_FLEET['name']}
- **己方舰艇数**: {len(own_ships)}艘
- **己方编队中心**: ({own_clon:.2f}°E, {own_clat:.2f}°N)
{own_ships_detail}
- **己方总载弹量**: {sum(s['missiles'] for s in own_ships)}发
- **敌方编队**: {ENEMY_FLEET['name']}
- **敌方舰艇数**: {len(enemy_ships)}艘
- **敌方编队中心**: ({enemy_center[0]:.4f}°E, {enemy_center[1]:.4f}°N)
{enemy_ships_detail}
- **敌方总SAM**: {sum(es.get('sam_count', 0) for es in enemy_ships)}枚
## 态势判断
- **双方距离**: {dist_km:.1f}km
- **相对方位**: {bearing:.1f}° (从己方中心指向敌方中心, 正北为0°)
- **中间点**: ({mid_lon:.2f}°E, {mid_lat:.2f}°N) — 可用于参考航渡中点
- **距离评估**: {'超出YJ-18射程(200km), 需航渡接近' if dist_km > 200 else '已在YJ-18射程内'}
- **距离评估(YJ-21)**: {'超出YJ-21射程(400km), 需航渡接近' if dist_km > 400 else '已在YJ-21射程内'}
## 图表说明
- 蓝色方块(■): 己方舰艇当前位置, 星号(★)为055型大型驱逐舰
- 深蓝色标注: 己方编队名称及舰名
- 红色倒三角(▼): 敌方舰艇位置
- 红色大叉(✕): 敌方编队中心
- 灰色虚线: 双方连线, 标注距离和方位角
- 浅蓝色标签: 己方编队信息框
- 浅红色标签: 敌方编队信息框
## 数据来源
- 己方编队: scenario_data.py → OWN_FLEET (预定义舰艇列表)
- 敌方编队: scenario_data.py → ENEMY_FLEET (中心坐标+舰艇模板)
- 敌方舰位: _build_enemy_formation() 根据中心坐标和模板自动生成环形布阵
- 本步骤为全链路起点, 后续所有步骤均读取本步骤输出的 data.json
"""
    mechanism = f"""# 步骤1: 态势感知 — 运行机理文档
## 数学模型
### 距离计算 (Haversine公式)
```
a = sin²(Δlat/2) + cos(lat1)·cos(lat2)·sin²(Δlon/2)
d = 2R·asin(√a)    R=6371km (地球平均半径)
```
本步骤计算结果: d = {dist_km:.1f}km
### 方位角计算 (大圆方位)
```
θ = atan2(sin(Δlon)·cos(lat2), cos(lat1)·sin(lat2) - sin(lat1)·cos(lat2)·cos(Δlon))
方位角 = (θ × 180/π + 360) % 360
```
本步骤计算结果: θ = {bearing:.1f}°
### 编队中心计算
```
center_lon = Σ(ship_lon) / N
center_lat = Σ(ship_lat) / N
```
己方: N={len(own_ships)}, center=({own_clon:.4f}, {own_clat:.4f})
### 敌方环形布阵
```
对每艘敌舰:
  angle_i = base_angle + i × (360° / N)
  ship_pos = offset_position(center, angle_i, ring_radius_km)
```
使用 offset_position 函数沿指定方位偏移指定距离, 得到各舰经纬度
## 计算流程
1. 从 scenario_data.py 读取己方舰艇列表 OWN_FLEET['ships'] → {len(own_ships)}艘
2. 计算己方编队中心: 所有舰艇经纬度算术平均 → ({own_clon:.2f}°E, {own_clat:.2f}°N)
3. 读取敌方编队中心坐标 ENEMY_FLEET['center'] → ({enemy_center[0]}°E, {enemy_center[1]}°N)
4. 调用 _build_enemy_formation() 按环形模板生成敌方各舰位置 → {len(enemy_ships)}艘
5. 调用 haversine_km() 计算双方中心距离 → {dist_km:.1f}km
6. 调用 geo_bearing() 计算相对方位角 → {bearing:.1f}°
7. 绘制态势图并保存 data.json
## 引擎函数
- `haversine_km(lon1, lat1, lon2, lat2)` → 两点球面距离(km)
- `geo_bearing(lon1, lat1, lon2, lat2)` → 大圆方位角(度)
- `offset_position(lon, lat, bearing, distance)` → 沿方位偏移后新坐标
- `_build_enemy_formation(center, ship_templates)` → 敌方环形布阵坐标
## 可调参数说明
| 参数 | 当前值 | 含义 | 调整建议 |
|------|--------|------|----------|
| OWN_FLEET | scenario_data | 己方编队配置 | 修改scenario_data.py |
| ENEMY_FLEET | scenario_data | 敌方编队配置 | 修改scenario_data.py |
| 无决策参数 | — | 本步骤零参数 | 自动获取态势 |
"""
    summary = f"""# 步骤1: 态势感知 — 摘要
## 本阶段任务
获取战场态势信息，建立己方与敌方编队的空间关系，为后续作战规划提供基础数据。
## 核心结论
- 己方**{OWN_FLEET['name']}**（{len(own_ships)}舰，总载弹{sum(s['missiles'] for s in own_ships)}发）与敌方**{ENEMY_FLEET['name']}**（{len(enemy_ships)}舰，总SAM{sum(es.get('sam_count', 0) for es in enemy_ships)}枚）对峙
- 双方距离 **{dist_km:.1f}km**，方位角 **{bearing:.1f}°**
- {'已在YJ-21射程(400km)内，可直接发起攻击' if dist_km <= 400 else '超出YJ-21射程(400km)，需航渡接近'}
- {'已在YJ-18射程(200km)内' if dist_km <= 200 else '超出YJ-18射程(200km)，需进一步机动'}
## 关键数据
| 项目 | 己方 | 敌方 |
|------|------|------|
| 编队名称 | {OWN_FLEET['name']} | {ENEMY_FLEET['name']} |
| 舰艇数量 | {len(own_ships)}舰 | {len(enemy_ships)}舰 |
| 编队中心 | ({own_clon:.2f}°E, {own_clat:.2f}°N) | ({enemy_center[0]:.4f}°E, {enemy_center[1]:.4f}°N) |
| 总载弹/SAM | {sum(s['missiles'] for s in own_ships)}发 | {sum(es.get('sam_count', 0) for es in enemy_ships)}枚 |
## 后续衔接
本步骤输出的 `data.json` 是全链路基础数据源，步骤2-9均读取此文件获取舰艇位置和编队信息。
"""
    return save_step_output(session_dir, STEP1_DIR, data, fig, explain, mechanism, summary)
