"""场景态势数据源 — 模拟从战场信息系统获取的实时态势。

大模型不需要构造这些数据，acquire_situation 直接从这里加载。
后续步骤的所有输入都从 acquire_situation 的输出中选取。
"""

# ═══════════════════════════════════════════════════════════════
# 己方编队 (南海，海南岛东南方向巡航)
# ═══════════════════════════════════════════════════════════════
OWN_FLEET = {
    "name": "辽宁舰编队",
    "ships": [
        {"id": "055-01",  "type": "055",  "lon": 110.00, "lat": 18.20, "missiles": 16, "role": "主力驱逐舰"},
        {"id": "052D-01", "type": "052D", "lon": 110.10, "lat": 18.35, "missiles": 8,  "role": "防空驱逐舰"},
        {"id": "052D-02", "type": "052D", "lon": 110.10, "lat": 18.05, "missiles": 8,  "role": "防空驱逐舰"},
        {"id": "054A-01", "type": "054A", "lon": 110.15, "lat": 18.40, "missiles": 8,  "role": "护卫舰"},
        {"id": "052D-03", "type": "052D", "lon": 109.95, "lat": 17.95, "missiles": 8,  "role": "防空驱逐舰"},
    ],
}

# ═══════════════════════════════════════════════════════════════
# 敌方编队 (南海中部，约360km东南方)
# ═══════════════════════════════════════════════════════════════
ENEMY_FLEET = {
    "name": "敌驱逐舰编队",
    "center": [113.0, 16.5],  # [lon, lat]
    "formation": "环形防御",
    "ships": [
        {
            "type": "Ticonderoga", "count": 1, "ring_radius_km": 0,
            "defense_per_ship": 12, "attack_per_ship": 7.0, "staying_power": 4,
            "sam_count": 64, "missile_count": 16, "priority": 1,
            "note": "巡洋舰，编队旗舰，防御力最强",
        },
        {
            "type": "Burke-III", "count": 2, "ring_radius_km": 20,
            "defense_per_ship": 8, "attack_per_ship": 5.6, "staying_power": 3,
            "sam_count": 48, "missile_count": 8, "priority": 2,
            "offset_deg": 45,
            "note": "驱逐舰，外围防御圈",
        },
    ],
}
