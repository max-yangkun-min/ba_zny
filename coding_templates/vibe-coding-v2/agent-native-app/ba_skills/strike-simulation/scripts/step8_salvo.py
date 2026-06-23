"""步骤8: 萨尔沃推演 — 读step1+step2+step5数据，只传决策参数."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from _common.engines.salvo import multi_round_salvo
from scripts._helpers import load_step_data, save_step_output
from scripts.consts import STEP1_DIR, STEP2_DIR, STEP5_DIR, STEP8_DIR
async def simulate_salvo(session_dir: str, params: dict = None) -> dict:
    """步骤8: Hughes萨尔沃齐射交换推演。
    Args:
        params:
            max_rounds — 最大推演轮次, 默认5
            alpha — 己方每舰攻击力系数, 默认9.6
            defense — 己方每舰防御力, 默认12.8
            staying_power — 己方每舰抗毁力, 默认3
            total_sams — 己方防空导弹总数, 默认160
            enemy_alpha — 敌方每舰攻击力系数, 默认5.6
    Example:
        params={"max_rounds": 5, "alpha": 9.6, "defense": 12.8}
    """
    sit = load_step_data(session_dir, STEP1_DIR)
    threat = load_step_data(session_dir, STEP2_DIR)
    weapon = load_step_data(session_dir, STEP5_DIR)
    p = params or {}
    # 自动从前序数据构造攻防参数
    own_ships = sit.get("own_fleet", {}).get("ships", [])
    fs = threat.get("fleet_stats", {})
    ws = weapon.get("summary", {})
    n_own = len(own_ships)
    n_enemy = fs.get("total_ships", 3)
    total_missiles = ws.get("total_missiles_assigned", 48)
    attacker = {
        "ships": n_own,
        "alpha": p.get("alpha", 9.6),
        "defense": p.get("defense", 12.8),
        "staying_power": p.get("staying_power", 3),
        "total_missiles": total_missiles,
        "total_sams": p.get("total_sams", 160),
    }
    defender = {
        "ships": n_enemy,
        "alpha": p.get("enemy_alpha", 5.6),
        "defense": fs.get("total_defense", 28) / max(n_enemy, 1),
        "staying_power": 3,
        "total_missiles": fs.get("total_missiles", 32),
        "total_sams": fs.get("total_sams", 160),
    }
    result = multi_round_salvo(attacker["ships"], defender["ships"],
                               attacker, defender, max_rounds=p.get("max_rounds", 5))
    rounds = result["rounds"]
    final = result["final_result"]
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(14, 12))
    rns = [0] + [r["round"] for r in rounds]
    a_s = [attacker["ships"]] + [r["A_ships_after"] for r in rounds]
    b_s = [defender["ships"]] + [r["B_ships_after"] for r in rounds]
    ax1.plot(rns, a_s, "b-o", lw=2.5, ms=8, label="己方"); ax1.plot(rns, b_s, "r--s", lw=2.5, ms=8, label="敌方")
    ax1.fill_between(rns, a_s, alpha=0.05, color="blue"); ax1.fill_between(rns, b_s, alpha=0.05, color="red")
    for r in rounds:
        if r["key_event"]:
            ax1.annotate(r["key_event"][:25], (r["round"], r["B_ships_after"]),
                         textcoords="offset points", xytext=(10, 10), fontsize=8, color="#C0392B",
                         arrowprops=dict(arrowstyle="->", color="gray"),
                         bbox=dict(boxstyle="round", facecolor="lightyellow"))
    ax1.set_xlabel("齐射轮次"); ax1.set_ylabel("剩余舰艇数")
    ax1.set_title(f'萨尔沃交换 — {final["outcome"]}', fontsize=14, fontweight="bold")
    ax1.legend(); ax1.grid(alpha=0.2)
    if rounds:
        x = np.arange(len(rounds)); w = 0.35
        ax2.bar(x - w/2, [r["A_missiles_fired"] for r in rounds], w, label="己方发射", color="#3498DB", alpha=0.4)
        ax2.bar(x - w/2, [r["leaked_to_B"] for r in rounds], w, label="突防命中敌方", color="#E74C3C", alpha=0.8)
        ax2.bar(x + w/2, [r["B_missiles_fired"] for r in rounds], w, label="敌方发射", color="#95A5A6", alpha=0.4)
        ax2.bar(x + w/2, [r["leaked_to_A"] for r in rounds], w, label="突防命中己方", color="#E67E22", alpha=0.8)
        for i, r in enumerate(rounds):
            if r["saturation_ratio"] > 1:
                ax2.text(i, r["A_missiles_fired"] + 0.5, f'饱和{r["saturation_ratio"]}x',
                         ha="center", fontsize=8, color="red", fontweight="bold")
        ax2.set_xticks(x); ax2.set_xticklabels([f'第{r["round"]}轮' for r in rounds])
        ax2.set_ylabel("导弹数"); ax2.set_title("逐轮攻防流量", fontsize=11); ax2.legend(fontsize=8)
    fig.tight_layout()
    # ── Save ──
    n_rounds = len(rounds)
    a_remaining = final.get("A_remaining", n_own)
    a_lost = final.get("A_lost", 0)
    b_remaining_f = final.get("B_remaining", 0)
    b_lost_f = final.get("B_lost", 0)
    outcome = final.get("outcome", "")
    missile_eff = final.get("missile_efficiency", 0)
    enemy_def_per = defender["defense"]
    rounds_detail = "\n".join(
        f"- **第{r['round']}轮**: "
        f"己方发射{r['A_missiles_fired']}发→突防{r['leaked_to_B']}发, "
        f"敌方发射{r['B_missiles_fired']}发→突防{r['leaked_to_A']}发, "
        f"饱和比{r['saturation_ratio']:.1f}x, "
        f"己方剩{r['A_ships_after']:.1f}舰 敌方剩{r['B_ships_after']:.1f}舰"
        + (f" [{r['key_event']}]" if r['key_event'] else "")
        for r in rounds
    )
    explain = f"""# 步骤8: 萨尔沃推演 — 解释文档
## 计算结果
- **推演结果**: {outcome}
- **推演轮次**: {n_rounds}轮
- **己方初始**: {n_own}舰, 总弹{total_missiles}发, α={attacker['alpha']}, d={attacker['defense']}
- **敌方初始**: {n_enemy}舰, 总弹{defender['total_missiles']}发, α={defender['alpha']}, d={enemy_def_per:.1f}
- **己方最终**: 存活{a_remaining:.0f}舰, 损失{a_lost:.0f}舰
- **敌方最终**: 存活{b_remaining_f:.0f}舰, 损失{b_lost_f:.0f}舰
- **导弹效率**: {missile_eff:.2f} (每发导弹平均毁伤)
### 逐轮详情
{rounds_detail}
## 图表说明
### 上图: 舰艇存活曲线
- 蓝色实线+圆点: 己方舰艇数随轮次变化
- 红色虚线+方块: 敌方舰艇数随轮次变化
- 浅色填充: 存活数面积可视化
- 标注气泡: 关键事件(如"敌舰全灭"、"饱和突防")
### 下图: 逐轮攻防流量
- 蓝色浅柱: 己方每轮发射导弹数
- 红色深柱: 突防命中敌方的导弹数
- 灰色浅柱: 敌方每轮发射导弹数
- 橙色深柱: 突防命中己方的导弹数
- 红色标注"饱和Nx": 饱和比>1时标注
## 决策参数
- alpha (己方) = {attacker['alpha']} (每舰每轮可发射导弹数)
- defense (己方) = {attacker['defense']} (每舰每轮可拦截导弹数)
- staying_power = {attacker['staying_power']} (每舰抗沉能力, 需命中γ发才沉)
- max_rounds = {p.get('max_rounds', 5)} (最大推演轮次)
- enemy_alpha = {defender['alpha']} (敌方攻击力)
- enemy_defense = {enemy_def_per:.1f} (敌方单舰防御力)
## 数据来源
- 己方舰数: step1_situation/data.json → own_fleet.ships
- 敌方防御力: step2_threat/data.json → fleet_stats
- 总导弹数: step5_weapons/data.json → summary.total_missiles_assigned
"""
    mechanism = f"""# 步骤8: 萨尔沃推演 — 运行机理文档
## 数学模型
### Hughes萨尔沃方程
```
己方齐射: A_salvo = α × A_ships (A发射的总导弹数)
敌方拦截: B_intercept = d_B × B_ships (B每轮可拦截数)
突防数:   leaked_to_B = max(0, A_salvo - B_intercept)
敌方损失: ΔB = leaked_to_B / γ_B (γ=抗沉力)
```
同理, 敌方对己方的攻击:
```
B_salvo = α_B × B_ships
A_intercept = d_A × A_ships
leaked_to_A = max(0, B_salvo - A_intercept)
ΔA = leaked_to_A / γ_A
```
### 饱和比
```
saturation_ratio = A_salvo / B_intercept
当 ratio > 1 → 饱和突防 (导弹数超过敌方拦截能力)
当 ratio < 1 → 被完全拦截
```
### 当前参数代入
```
第1轮:
  A_salvo = {attacker['alpha']} × {n_own} = {attacker['alpha']*n_own:.0f}发
  B_intercept = {enemy_def_per:.1f} × {n_enemy} = {enemy_def_per*n_enemy:.0f}发
  饱和比 = {attacker['alpha']*n_own:.0f}/{enemy_def_per*n_enemy:.0f} = {attacker['alpha']*n_own/(max(enemy_def_per*n_enemy,1)):.1f}x
```
## 计算流程
1. 从步骤1读取己方舰数 → {n_own}舰
2. 从步骤2读取敌方防御参数 → 总防御{defender['defense']*n_enemy:.0f}
3. 从步骤5读取总导弹数 → {total_missiles}发
4. 构造 attacker/defender 参数字典
5. 调用 multi_round_salvo() 执行多轮推演
6. 每轮: 双方同时齐射 → 计算突防 → 计算损失 → 更新舰数
7. 终止条件: 一方舰艇归零 或 达到最大轮次
8. 记录关键事件(首次饱和、首舰沉没、全灭等)
## 引擎函数
- `multi_round_salvo(A_ships, B_ships, attacker, defender, max_rounds)` → 多轮萨尔沃推演
## 可调参数说明
| 参数 | 默认值 | 含义 | 调整建议 |
|------|--------|------|----------|
| alpha | 9.6 | 己方每舰攻击力 | 越大火力越猛 |
| defense | 12.8 | 己方每舰防御力 | 越大拦截越强 |
| staying_power | 3 | 抗沉力(需命中数) | 055型可设4-5 |
| max_rounds | 5 | 最大推演轮次 | 一般3-5轮即分胜负 |
| enemy_alpha | 5.6 | 敌方攻击力 | 根据情报调整 |
"""
    first_sat = next((r for r in rounds if r["saturation_ratio"] > 1), None)
    summary = f"""# 步骤8: 萨尔沃推演 — 摘要
## 本阶段任务
基于Hughes萨尔沃齐射方程模拟双方多轮攻防对抗，推演战斗过程并评估最终胜负。
## 核心结论
- **推演结果: {outcome}**
- 推演共 **{n_rounds}** 轮，己方{n_own}舰 vs 敌方{n_enemy}舰
- 己方最终: 存活 **{a_remaining:.0f}** 舰，损失 **{a_lost:.0f}** 舰
- 敌方最终: 存活 **{b_remaining_f:.0f}** 舰，损失 **{b_lost_f:.0f}** 舰
- 导弹效率: **{missile_eff:.2f}**（每发导弹平均毁伤值）
""" + (f"- 首轮即实现饱和突防（饱和比{first_sat['saturation_ratio']:.1f}x）\n" if first_sat else "") + """
## 逐轮推演
| 轮次 | 己方发射 | 突防敌方 | 敌方发射 | 突防己方 | 饱和比 | 己方剩余 | 敌方剩余 |
|------|---------|---------|---------|---------|--------|---------|---------|
""" + "\n".join(
        f"| 第{r['round']}轮 | {r['A_missiles_fired']}发 | {r['leaked_to_B']}发 "
        f"| {r['B_missiles_fired']}发 | {r['leaked_to_A']}发 "
        f"| {r['saturation_ratio']:.1f}x | {r['A_ships_after']:.1f}舰 | {r['B_ships_after']:.1f}舰 |"
        for r in rounds
    ) + """
## 后续衔接
步骤9（综合全景图）将汇总推演结果，结合前8步数据生成作战全景评估。
"""
    return save_step_output(session_dir, STEP8_DIR, result, fig, explain, mechanism, summary)
