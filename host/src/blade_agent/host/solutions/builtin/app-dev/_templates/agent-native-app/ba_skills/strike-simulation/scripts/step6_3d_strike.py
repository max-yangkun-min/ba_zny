"""步骤6: 多弹道协同打击3D图 — 基于fire_plan四元组+经纬度."""
import sys
import math
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from _common.engines.missile_types import MISSILE_CATALOG, calc_combo_bonus
from scripts._helpers import load_step_data, save_step_output
from scripts.consts import STEP1_DIR, STEP5_DIR, STEP6_DIR
def _build_3d_arc(src_xy, tgt_xy, traj_type, n_pts=80):
    """在2D平面上生成一条弹道弧线 (x, y, z)，z是高度。
    src_xy, tgt_xy: (x_km, y_km) 相对坐标
    traj_type: "high"/"mid"/"low"
    返回: (xs, ys, zs) 列表
    """
    sx, sy = src_xy
    tx, ty = tgt_xy
    xs, ys, zs = [], [], []
    dist = math.hypot(tx - sx, ty - sy)
    peak_map = {"high": 60.0, "mid": 5.0, "low": 0.5}
    peak = peak_map.get(traj_type, 5.0)
    for i in range(n_pts):
        t = i / (n_pts - 1)
        x = sx + (tx - sx) * t
        y = sy + (ty - sy) * t
        if traj_type == "high":
            z = peak * 4 * t * (1 - t)
            if t > 0.88:
                z = peak * 4 * 0.88 * 0.12 * (1 - ((t - 0.88) / 0.12) ** 2)
        elif traj_type == "low":
            z = peak
            if t > 0.9:
                z = peak * (1 - (t - 0.9) / 0.1)
        else:
            z = peak
            if t > 0.75:
                z = peak * (1 - (t - 0.75) / 0.25)
        xs.append(x)
        ys.append(y)
        zs.append(max(z, 0))
    return xs, ys, zs
async def render_3d_strike(session_dir: str) -> dict:
    """步骤6: 多弹道协同打击3D图。无决策参数。"""
    sit = load_step_data(session_dir, STEP1_DIR)
    weapon = load_step_data(session_dir, STEP5_DIR)
    fire_plan = weapon.get("fire_plan", [])
    assignments = weapon.get("assignments", [])
    enemy_fleet = sit.get("enemy_fleet", {})
    enemy_center = enemy_fleet.get("center", [113, 16.5])
    enemy_ships = enemy_fleet.get("ships", [])
    # ── 经纬度→相对km坐标(以敌编队中心为原点) ──
    def lonlat_to_km(lon, lat):
        if lon is None or lat is None:
            return (0, 0)
        dx = (lon - enemy_center[0]) * 111.32 * math.cos(math.radians(enemy_center[1]))
        dy = (lat - enemy_center[1]) * 111.32
        return (dx, dy)
    # ── Plot ──
    fig = plt.figure(figsize=(18, 14))
    ax = fig.add_subplot(111, projection="3d")
    traj_colors = {"high": "#E74C3C", "mid": "#2ECC71", "low": "#3498DB"}
    traj_labels = {"high": "高弹道(YJ-21)", "mid": "中弹道(YJ-83)", "low": "低弹道(YJ-18)"}
    plotted_types = set()
    # 1. 收集所有坐标(经纬度)用于确定范围
    all_lons, all_lats = [], []
    for fp in fire_plan:
        if fp.get("source_lon"): all_lons.append(fp["source_lon"]); all_lats.append(fp["source_lat"])
        if fp.get("target_lon"): all_lons.append(fp["target_lon"]); all_lats.append(fp["target_lat"])
    for es in enemy_ships:
        all_lons.append(es["lon"]); all_lats.append(es["lat"])
    if not all_lons:
        all_lons, all_lats = [112, 114], [16, 18]
    # 用经纬度作为X/Y轴(而不是km)
    lon_min, lon_max = min(all_lons) - 0.3, max(all_lons) + 0.3
    lat_min, lat_max = min(all_lats) - 0.3, max(all_lats) + 0.3
    # 海面网格(经纬度)
    grid_lons = np.linspace(lon_min, lon_max, 20)
    grid_lats = np.linspace(lat_min, lat_max, 20)
    glon, glat = np.meshgrid(grid_lons, grid_lats)
    ax.plot_surface(glon, glat, np.zeros_like(glon), color="#4A90D9", alpha=0.10,
                    edgecolor="#6BAED6", linewidth=0.3)
    # 经纬度换算函数(直接用经纬度,高度用km)
    def ll(lon, lat):
        return (lon, lat) if lon and lat else (enemy_center[0], enemy_center[1])
    # 2. 敌方舰艇标记(经纬度)
    for es in enemy_ships:
        elon, elat = es.get("lon"), es.get("lat")
        ax.scatter([elon], [elat], [0], marker="X", s=300, c="#E74C3C",
                   edgecolors="darkred", linewidths=2, zorder=8)
        ax.text(elon, elat, 3, f'{es["id"]}\n({es["type"]})', fontsize=8,
                color="#C0392B", fontweight="bold", ha="center")
    # 3. 己方发射点标记(经纬度,去重)
    source_plotted = set()
    for fp in fire_plan:
        sid = fp["source_ship"]
        if sid in source_plotted:
            continue
        source_plotted.add(sid)
        slon, slat = ll(fp.get("source_lon"), fp.get("source_lat"))
        ax.scatter([slon], [slat], [0], marker="s", s=100, c="#3498DB",
                   edgecolors="navy", linewidths=0.8, zorder=7)
        ax.text(slon, slat, 2, sid, fontsize=7, color="navy", ha="center")
    # 4. 弹道弧线(经纬度X/Y + km高度Z)
    for fp in fire_plan:
        slon, slat = ll(fp.get("source_lon"), fp.get("source_lat"))
        tlon, tlat = ll(fp.get("target_lon"), fp.get("target_lat"))
        mtype = fp.get("missile_type", "YJ-18")
        cat = MISSILE_CATALOG.get(mtype, MISSILE_CATALOG["YJ-18"])
        tt = cat["trajectory"]
        color = traj_colors.get(tt, "#999")
        label = traj_labels.get(tt) if tt not in plotted_types else None
        plotted_types.add(tt)
        # 弧线: X/Y用经纬度插值, Z用高度(km)
        xs, ys, zs = _build_3d_arc((slon, slat), (tlon, tlat), tt)
        lw = 2.5 if tt == "high" else 2.0
        ax.plot(xs, ys, zs, color=color, linewidth=lw, alpha=0.7, label=label)
    # 5. 样式(经纬度轴)
    ax.set_xlabel("经度 (°E)", fontsize=10)
    ax.set_ylabel("纬度 (°N)", fontsize=10)
    ax.set_zlabel("高度 (km)", fontsize=10)
    # 汇总
    all_merged = {}
    total_missiles = 0
    for fp in fire_plan:
        mt = fp["missile_type"]
        cnt = fp["missiles"]
        all_merged[mt] = all_merged.get(mt, 0) + cnt
        total_missiles += cnt
    overall_combo = calc_combo_bonus(list(all_merged.keys()))
    type_desc = " + ".join(f'{MISSILE_CATALOG[mt]["name"]}x{cnt}' for mt, cnt in all_merged.items())
    n_targets = len(assignments)
    ax.set_title(
        f'多弹道协同打击 — {n_targets}个目标\n'
        f'{type_desc} | 共{total_missiles}发 | 组合增益x{overall_combo}',
        fontsize=13, fontweight="bold", pad=20)
    ax.legend(loc="upper left", fontsize=10)
    # 侧面视角——能看清高弹道抛物线
    ax.view_init(elev=15, azim=-60)
    ax.set_xlim(lon_min, lon_max)
    ax.set_ylim(lat_min, lat_max)
    ax.set_zlim(-2, 70)
    ax.xaxis.pane.fill = False
    ax.yaxis.pane.fill = False
    ax.zaxis.pane.fill = False
    # 毁伤标注
    all_damage = []
    for a in assignments:
        p_kill = a.get("expected_kill_prob", 0)
        dmg = "击沉" if p_kill >= 0.95 else "重伤" if p_kill >= 0.7 else "中伤" if p_kill >= 0.4 else "轻伤" if p_kill >= 0.1 else "未命中"
        all_damage.append({
            "target_id": a["target_id"], "target_type": a.get("target_type", ""),
            "missiles": a.get("assigned_missiles", 0), "combo_bonus": a.get("combo_bonus", 1),
            "warhead_kg": round(a.get("total_warhead_kg", 0)),
            "kill_prob": round(p_kill, 3), "damage_level": dmg,
            "damage_pct": round(p_kill * 100, 1),
        })
    dmg_text = "\n".join(f"{d['target_id']}: {d['damage_level']}({d['damage_pct']}%) {d['missiles']}发"
                         for d in all_damage)
    ax.text2D(0.02, 0.02, f"毁伤预估:\n{dmg_text}",
              transform=ax.transAxes, fontsize=9, verticalalignment="bottom",
              bbox=dict(boxstyle="round", facecolor="lightyellow", alpha=0.9))
    # ── Save ──
    data = {
        "targets_count": n_targets,
        "total_missiles": total_missiles,
        "combo_bonus": overall_combo,
        "type_breakdown": all_merged,
        "fire_plan_count": len(fire_plan),
        "damage_assessment": all_damage,
    }
    fp_detail = "\n".join(
        f"- {fp['source_ship']}(轴{fp['source_axis']}) → {fp['target_id']}: "
        f"{fp['missile_type']}x{fp['missiles']}"
        for fp in fire_plan
    )
    damage_table = "\n".join(
        f"| {d['target_id']} | {d['target_type']} | {d['missiles']}发 "
        f"| {d['warhead_kg']}kg | x{d['combo_bonus']} "
        f"| **{d['damage_level']}** | {d['damage_pct']}% |"
        for d in all_damage
    )
    explain = f"""# 步骤6: 多弹道协同打击3D — 解释文档
## 火力分配四元组 (己方舰→敌舰→弹种→弹数)
{fp_detail}
## 毁伤效果表
| 目标 | 类型 | 导弹 | 战斗部 | 增益 | 毁伤等级 | 概率 |
|------|------|------|--------|------|---------|------|
{damage_table}
## 图表说明
- X/Y轴: 以敌编队中心为原点的相对距离(km)
- Z轴: 高度(km), 高弹道峰值约60km
- 蓝色半透明平面: 海面(z=0)
- 红色X: 敌方舰艇(经纬度换算到km相对坐标)
- 蓝色方块: 己方发射阵位
- 红色弧线: 高弹道(YJ-21) — 60km抛物线俯冲
- 蓝色弧线: 低弹道(YJ-18) — 掠海0.5km
- 绿色弧线: 中弹道(YJ-83) — 5km巡航
## 毁伤等级标准
- **击沉** (P>=95%): 远超抗打击力
- **重伤** (70%<=P<95%): 丧失战斗力
- **中伤** (40%<=P<70%): 部分受损
- **轻伤** (10%<=P<40%): 轻微损伤
"""
    mechanism = f"""# 步骤6: 多弹道协同打击3D — 运行机理文档
## 坐标转换
经纬度 → 相对km (以敌编队中心为原点):
```
dx_km = (lon - center_lon) × 111.32 × cos(center_lat)
dy_km = (lat - center_lat) × 111.32
```
## 弹道模型
### 高弹道 (YJ-21)
- 峰值: 60km, 形状: z = 60 × 4t(1-t)
- 末段(t>0.88): 陡峭俯冲
### 低弹道 (YJ-18)
- 巡航高度: 0.5km, 末段下降
### 中弹道 (YJ-83)
- 巡航高度: 5km, 75%处开始下降
## fire_plan 四元组
每条记录: (source_ship, target_id, missile_type, missiles)
共{len(fire_plan)}条火力分配记录
## 数据来源
- 舰艇位置: step1_situation/data.json
- 火力分配: step5_weapons/data.json → fire_plan
"""
    sunk_count = sum(1 for d in all_damage if d["damage_level"] == "击沉")
    heavy_count = sum(1 for d in all_damage if d["damage_level"] == "重伤")
    summary = f"""# 步骤6: 多弹道协同打击3D — 摘要
## 本阶段任务
以3D视角可视化展示多弹道协同打击效果，直观呈现高/中/低三种弹道从不同方向汇聚目标的攻击态势。
## 核心结论
- 打击 **{n_targets}** 个目标，共 **{total_missiles}** 发导弹
- 弹种构成: {type_desc}
- 整体弹道组合增益: **x{overall_combo}**（多弹道协同提升突防和毁伤效果）
## 毁伤预估
| 目标 | 类型 | 导弹数 | 战斗部(kg) | 增益 | 毁伤等级 | 概率 |
|------|------|--------|-----------|------|---------|------|
""" + "\n".join(
        f"| {d['target_id']} | {d['target_type']} | {d['missiles']}发 "
        f"| {d['warhead_kg']}kg | x{d['combo_bonus']} "
        f"| **{d['damage_level']}** | {d['damage_pct']}% |"
        for d in all_damage
    ) + f"""
- 预计击沉 **{sunk_count}** 艘，重伤 **{heavy_count}** 艘
## 后续衔接
本步骤为可视化分析阶段，数据供步骤9（综合全景图）汇总使用。
"""
    return save_step_output(session_dir, STEP6_DIR, data, fig, explain, mechanism, summary)
