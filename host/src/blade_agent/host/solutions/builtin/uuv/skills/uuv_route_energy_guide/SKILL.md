---
name: uuv_route_energy_guide
description: "使用求解平台进行 UUV 航路能耗评估的操作指南，包含 API 调用方法、参数说明、结果解读和报告模板"
summary: "UUV 航路能耗求解指南"
---

## 何时使用

当需要对一条 UUV 航路进行能耗可行性验证时使用。已有航路方案（航点坐标列表），需要调用求解平台获取洋流数据并计算能耗。

## 前置条件

- 求解平台已启动，地址由 `UUV_SP_ENDPOINT` 环境变量指定（默认 `http://localhost:8040`）
- 在调用任何接口前先健康检查：
  ```bash
  SP="${UUV_SP_ENDPOINT:-http://localhost:8040}"
  curl -s "$SP/health"
  # 期望返回 {"status":"ok"}
  ```

## UUV 预设参数

| 型号 | 直径 | 长度 | 电池 | 设备功耗 | 推进效率 | form_drag_coeff |
|------|------|------|------|----------|----------|-----------------|
| 轻型 | 0.324m | 2.5m | 3 kWh | 25W | 0.55 | 0.018 |
| 中型 | 0.533m | 5.0m | 15 kWh | 50W | 0.65 | 0.015 |
| 重型 | 0.8m | 8.0m | 60 kWh | 120W | 0.70 | 0.012 |

## 求解平台 API

### 1. 同步航行分析（推荐）

一次性完成沿航路洋流采样 + 逐段能耗计算，阻塞直到完成：

```bash
SP="${UUV_SP_ENDPOINT:-http://localhost:8040}"
curl -s -X POST "$SP/api/tasks/sync" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "navigate",
    "payload": {
      "waypoints": [
        {"lat": 18.2, "lon": 111.5, "depth_m": 50},
        {"lat": 19.5, "lon": 113.2, "depth_m": 120},
        {"lat": 20.8, "lon": 114.5, "depth_m": 60}
      ],
      "uuv_speed_knots": 5,
      "sample_interval_km": 10,
      "hull_diameter_m": 0.533,
      "hull_length_m": 5.0,
      "battery_capacity_kwh": 15.0,
      "hotel_load_w": 50.0,
      "propulsion_efficiency": 0.65,
      "form_drag_coeff": 0.015
    }
  }'
```

**返回结果关键字段：**
- `result.feasible` — 电量是否充足（true/false）
- `result.total_energy_wh` — 总能耗（Wh）
- `result.battery_used_pct` — 电池用量百分比
- `result.battery_remaining_pct` — 电池剩余百分比
- `result.total_distance_km` — 总距离（km）
- `result.total_duration_hours` — 总耗时（h）
- `result.avg_power_w` — 平均功率（W）
- `result.legs` — 各大段详情数组
- `result.sub_segments` — 各采样小段（~10km）详情数组
- `result.summary` — 文字摘要

**legs 数组每项字段：**
`from_coord`, `to_coord`, `heading_deg`, `distance_km`, `duration_hours`, `avg_power_w`, `energy_wh`, `drag_n`, `current_desc`（顺流/逆流/横流/静水）, `water_temp_c`, `depth_m`

### 2. 异步航行分析

提交后台任务，适合长航路或批量分析：

```bash
# 提交
TASK=$(curl -s -X POST "$SP/api/tasks" \
  -H "Content-Type: application/json" \
  -d '{"type": "navigate", "payload": {...}}')
TASK_ID=$(echo $TASK | jq -r '.id')

# 轮询状态
curl -s "$SP/api/tasks/$TASK_ID" | jq '{status, progress, result}'
```

### 3. 单点能耗评估

评估某个特定位置/条件下的 UUV 单点能耗，用于比较分析：

```bash
curl -s -X POST "$SP/api/uuv/energy" \
  -H "Content-Type: application/json" \
  -d '{
    "depth_m": 100,
    "water_temp_c": 18,
    "salinity_psu": 35,
    "current_u_ms": 0.1,
    "current_v_ms": -0.05,
    "uuv_speed_knots": 5,
    "uuv_heading_deg": 225
  }'
```

### 4. 洋流数据查询

获取某个区域的洋流场数据，用于了解海域洋流态势：

```bash
curl -s -X POST "$SP/api/ocean/currents" \
  -H "Content-Type: application/json" \
  -d '{"coord1": [15, 110], "coord2": [22, 120], "depth": 0}'
```

## 结果解读

### 可行性判断
- `feasible: true` → 电池电量足够完成全程
- `feasible: false` → 电量不足，需要优化

### 洋流影响
- `current_desc: "顺流"` → 洋流方向与航向一致，降低能耗
- `current_desc: "逆流"` → 洋流方向与航向相反，增加能耗
- 关注各段 `avg_power_w` 的差异，差异大说明洋流影响显著

### 能耗估算原理
- 阻力 ∝ 相对水速² （v_uuv - v_current 的平方）
- 功率 ∝ 相对水速³
- 低速更省电，但航程时间更长
- 深层洋流通常更弱，但水温更低、粘度更大

## 报告输出模板

```markdown
## UUV 航行能耗分析报告

### 航路概览
- 航路：A → A1 → ... → B
- 总距离：xxx km
- 总耗时：xxx h
- UUV 型号：中型（电池 15 kWh）
- 航速：5 节

### 能耗结论
- **总能耗：xxx kWh**
- **电池用量：xx.x%**
- **可行性：✅ 电量充足 / ❌ 电量不足**

### 各段分析
| 段 | 距离 | 功率 | 能耗 | 洋流 | 水温 | 深度 |
|---|---|---|---|---|---|---|
| A→A1 | xxx km | xxx W | xxx Wh | 顺流/逆流 | xx°C | xxm |

### 建议
（根据分析结果给出针对性建议）
```

## 优化策略

当 `feasible: false` 时，按以下优先级尝试优化：

1. **降低航速** — 最有效。功率与速度近似三次方关系，降 1 节可能省 30%+ 能耗
2. **更换更大型号 UUV** — 增加电池容量（中型 15kWh → 重型 60kWh）
3. **调整航路** — 绕行避开强逆流区域，虽然距离增加但总能耗可能降低
4. **调整航行深度** — 深层洋流通常更弱，可以减少逆流影响

每次调整后重新调用求解平台验证效果，对比前后 `battery_used_pct` 变化。

## 注意事项

- 坐标使用十进制度数（18.2°N = 18.2, 111.5°E = 111.5）
- 南海常见航速范围 3-8 节，深度 0-500m
- 洋流数据来自 HYCOM 海洋模型，首次请求某区域可能较慢
- `sample_interval_km` 控制采样精度，默认 10km，越小越精确但越慢
