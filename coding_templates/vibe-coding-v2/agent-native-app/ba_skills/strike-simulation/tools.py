"""航母编队多轴反舰饱和打击 — 9步工具链 (经纬度版)."""
from scripts.step1_situation import acquire_situation
from scripts.step2_threat import assess_enemy_fleet
from scripts.step3_transit import plan_transit
from scripts.step4_deployment import plan_strike_deployment
from scripts.step5_weapons import assign_weapons
from scripts.step6_3d_strike import render_3d_strike
from scripts.step7_routes import plan_routes_and_tot
from scripts.step8_salvo import simulate_salvo
from scripts.step9_overview import render_battle_overview

__all__ = [
    "acquire_situation",       # 步骤1: 态势感知(零参数)
    "assess_enemy_fleet",      # 步骤2: 威胁评估(权重可调)
    "plan_transit",            # 步骤3: 航渡规划(航速/射程可调)
    "plan_strike_deployment",  # 步骤4: 阵型展开(阵型/轴数可调)
    "assign_weapons",          # 步骤5: 武器分配(策略可调)
    "render_3d_strike",        # 步骤6: 3D弹道协同分析
    "plan_routes_and_tot",     # 步骤7: 导弹航线+TOT同步
    "simulate_salvo",          # 步骤8: 萨尔沃推演
    "render_battle_overview",  # 步骤9: 综合态势全景图
]
