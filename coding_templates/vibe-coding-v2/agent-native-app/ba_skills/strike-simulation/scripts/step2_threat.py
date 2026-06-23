"""步骤2: 敌编队威胁评估 — 读step1数据，只传决策权重."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from _common.engines.naval_formation import km_to_deg_lon
from scripts._helpers import load_step_data, save_step_output, _geo_plot_setup, create_geo_axes
from scripts.consts import STEP1_DIR, STEP2_DIR
async def assess_enemy_fleet(session_dir: str, weights: dict = None) -> dict:
    """步骤2: 敌编队威胁评估，按权重排序目标优先级。
    调用前必须先用 Ask Human Question 询问用户选择权重策略:
      1. 均衡评估 — defense=0.3, attack=0.3, value=0.4
      2. 先灭威胁 — defense=0.1, attack=0.6, value=0.3
      3. 斩首策略 — defense=0.1, attack=0.1, value=0.8
      4. 自定义权重
    Args:
        weights:
            defense_weight — 防御力权重, 默认0.3
            attack_weight — 攻击力权重, 默认0.3
            value_weight — 战略价值权重, 默认0.4
    Example:
        weights={"defense_weight": 0.1, "attack_weight": 0.6, "value_weight": 0.3}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    fleet = sit.get("enemy_fleet", {})
    ships = fleet.get("ships", [])
    center = fleet.get("center", [113, 16.5])
    w = weights or {}
    w_def = w.get("defense_weight", 0.3)
    w_atk = w.get("attack_weight", 0.3)
    w_val = w.get("value_weight", 0.4)
    assessed = []
    for i, s in enumerate(ships):
        d = s.get("defense_per_ship", 8)
        beta = s.get("attack_per_ship", 5.6)
        gamma = s.get("staying_power", 3)
        raw_priority = s.get("priority", i + 1)
        value_score = (5 - raw_priority) * 2.5
        threat_score = round(d * w_def + beta * w_atk + value_score * w_val, 1)
        assessed.append({
            **s, "defense": d, "attack": beta, "staying_power": gamma,
            "threat_score": threat_score, "priority_rank": raw_priority,
        })
    assessed.sort(key=lambda x: -x["threat_score"])
    # 同分同级(同型同分的舰得到相同优先级)
    current_rank = 1
    for i, s in enumerate(assessed):
        if i > 0 and s["threat_score"] < assessed[i - 1]["threat_score"]:
            current_rank = i + 1
        s["priority_rank"] = current_rank
    total_sams = sum(s.get("sam_count", 48) for s in assessed)
    total_missiles = sum(s.get("missile_count", 8) for s in assessed)
    total_defense = sum(s["defense"] for s in assessed)
    # ── Plot ──
    fig, ax = create_geo_axes(figsize=(10, 10))
    _geo_plot_setup(ax, f"敌编队威胁评估 — {len(assessed)}舰 总SAM{total_sams}枚")
    prio_colors = {1: "#E74C3C", 2: "#E67E22", 3: "#F1C40F", 4: "#3498DB"}
    for s in assessed:
        c = prio_colors.get(s["priority_rank"], "#999")
        size = s["defense"] * 80
        ax.scatter(s["lon"], s["lat"], s=size, c=c, alpha=0.6, edgecolors="black",
                   linewidths=1, zorder=5)
        ax.annotate(f'{s["id"]}\nd={s["defense"]} β={s["attack"]}\n'
                    f'γ={s["staying_power"]} 威胁{s["threat_score"]} P{s["priority_rank"]}',
                    (s["lon"], s["lat"]), textcoords="offset points", xytext=(15, 5),
                    fontsize=8, bbox=dict(boxstyle="round", facecolor="lightyellow", alpha=0.9))
    ax.scatter(center[0], center[1], marker="+", s=100, c="red", linewidths=2, zorder=6)
    ring_radii = set(s.get("ring_radius_km", 0) for s in assessed if s.get("ring_radius_km", 0) > 0)
    for r in ring_radii:
        deg = km_to_deg_lon(r, center[1])
        c = plt.Circle(center, deg, fill=False, linestyle=":", color="red", alpha=0.3,
                       transform=ax.transData)
        ax.add_patch(c)
    margin = max(ring_radii, default=20) * 0.02 + 0.3
    ax.set_extent([center[0] - margin, center[0] + margin,
                   center[1] - margin, center[1] + margin])
    handles = [mpatches.Patch(color=prio_colors.get(i, "#999"), label=f"优先级{i}" +
               ("(最高)" if i == 1 else "")) for i in sorted(set(s["priority_rank"] for s in assessed))]
    ax.legend(handles=handles, title="气泡大小=防御力", loc="upper left")
    ax.text(0.98, 0.02, f"权重: 防御{w_def} 攻击{w_atk} 价值{w_val}",
            transform=ax.transAxes, ha="right", fontsize=9,
            bbox=dict(boxstyle="round", facecolor="white", alpha=0.8))
    # ── Save ──
    data = {
        "assessed_ships": assessed,
        "fleet_stats": {
            "total_ships": len(assessed), "total_sams": total_sams,
            "total_missiles": total_missiles, "total_defense": total_defense,
            "fleet_intercept_per_round": total_defense,
        },
        "weights_used": {"defense_weight": w_def, "attack_weight": w_atk, "value_weight": w_val},
    }
    ships_detail = "\n".join(
        f"- **P{s['priority_rank']} {s['id']}** ({s['type']}): "
        f"威胁分={s['threat_score']}, 防御d={s['defense']}, "
        f"攻击β={s['attack']}, 抗沉γ={s['staying_power']}, "
        f"SAM={s.get('sam_count', 48)}枚"
        for s in assessed
    )
    explain = f"""# 步骤2: 敌编队威胁评估 — 解释文档
## 计算结果
- **评估舰艇数**: {len(assessed)}艘
- **威胁评估权重**: 防御力={w_def}, 攻击力={w_atk}, 战略价值={w_val}
- **总SAM数量**: {total_sams}枚
- **总反舰导弹**: {total_missiles}枚
- **编队总防御力**: {total_defense} (每轮可拦截导弹数)
- **单舰平均防御力**: {total_defense / max(len(assessed), 1):.1f}
### 各舰威胁排序
{ships_detail}
## 图表说明
- 气泡大小: 与该舰防御力(d值)成正比, d越大气泡越大
- 气泡颜色: 按优先级着色 — 红色=P1(最高), 橙色=P2, 黄色=P3, 蓝色=P4
- 标注信息: 舰名、防御力d、攻击力β、抗沉力γ、威胁分、优先级
- 红色+号: 敌编队中心位置
- 红色虚线圆: 各舰环形阵位半径(km)
- 右下角文字: 当前使用的权重配置
## 决策参数
- defense_weight = {w_def} (防御力权重: 越高越优先打击防御强的舰艇)
- attack_weight = {w_atk} (攻击力权重: 越高越优先打击攻击力强的舰艇)
- value_weight = {w_val} (战略价值权重: 越高越优先打击航母等高价值目标)
- 均衡策略: (0.3, 0.3, 0.4) — 兼顾各维度
- 先灭威胁: (0.1, 0.6, 0.3) — 优先消除攻击力强的目标
- 斩首策略: (0.1, 0.1, 0.8) — 集中打击航母等核心目标
## 数据来源
- 敌方舰艇列表: step1_situation/data.json → enemy_fleet.ships
- 敌方编队中心: step1_situation/data.json → enemy_fleet.center
- 各舰属性(defense_per_ship, attack_per_ship, staying_power, priority): 随舰艇模板携带
"""
    mechanism = f"""# 步骤2: 敌编队威胁评估 — 运行机理文档
## 数学模型
### 威胁评分公式
```
value_score = (5 - raw_priority) × 2.5
threat_score = d × w_def + β × w_atk + value_score × w_val
```
其中:
- d = defense_per_ship (该舰每轮可拦截的导弹数)
- β = attack_per_ship (该舰每轮可发射的反舰导弹数)
- raw_priority = 舰艇模板中的原始优先级(1=航母, 4=护卫舰)
- value_score 将 raw_priority 转换为0-10的价值分, priority=1 → value=10
### 当前权重配置
```
w_def  = {w_def}   → 防御维度贡献 = d × {w_def}
w_atk  = {w_atk}   → 攻击维度贡献 = β × {w_atk}
w_val  = {w_val}   → 价值维度贡献 = value × {w_val}
```
## 计算流程
1. 读取步骤1输出的敌方舰艇列表 → {len(assessed)}艘
2. 对每艘舰提取 d, β, γ, raw_priority
3. 计算 value_score = (5 - raw_priority) × 2.5
4. 加权求和得 threat_score
5. 按 threat_score 降序排列 → 分配 priority_rank
6. 汇总编队统计: 总SAM={total_sams}, 总防御={total_defense}
7. 绘制气泡图, 气泡大小=d×80, 颜色=优先级
## 引擎函数
- `km_to_deg_lon(km, lat)` → 将km距离转为经度偏移(用于绘制环形阵位圈)
- `load_step_data(session_dir, STEP1_DIR)` → 读取步骤1输出
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| defense_weight | 0.3 | 防御力权重 | 越大越优先打击防空强舰 |
| attack_weight | 0.3 | 攻击力权重 | 越大越优先消除攻击威胁 |
| value_weight | 0.4 | 战略价值权重 | 越大越优先打击高价值目标 |
| 三者之和 | 1.0 | 建议归一化 | 非强制, 但利于比较 |
"""
    top_target = assessed[0] if assessed else {}
    summary = f"""# 步骤2: 敌编队威胁评估 — 摘要
## 本阶段任务
对敌方编队各舰进行多维度威胁评估（防御力、攻击力、战略价值），确定打击优先级排序。
## 核心结论
- 共评估敌方 **{len(assessed)}** 艘舰艇，采用权重配置：防御{w_def}/攻击{w_atk}/价值{w_val}
- **最高优先目标**: {top_target.get('id', 'N/A')}（{top_target.get('type', 'N/A')}），威胁分={top_target.get('threat_score', 0)}
- 敌编队总防御力 **{total_defense}**（每轮可拦截{total_defense}发导弹），总SAM **{total_sams}**枚
- 敌编队总反舰导弹 **{total_missiles}** 枚，具备反击能力
## 威胁排序
| 排名 | 舰艇 | 类型 | 威胁分 | 防御力 | SAM |
|------|------|------|--------|--------|-----|
""" + "\n".join(
        f"| P{s['priority_rank']} | {s['id']} | {s['type']} | {s['threat_score']} | {s['defense']} | {s.get('sam_count', 48)} |"
        for s in assessed
    ) + """
## 后续衔接
步骤5（武器分配）将依据本步骤的优先级排序决定弹药分配策略，P1目标获得最多火力投入。
"""
    return save_step_output(session_dir, STEP2_DIR, data, fig, explain, mechanism, summary)
