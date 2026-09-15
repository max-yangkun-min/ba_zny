# 需求文档

## 简介

Solution 角色可以声明需提前提供给智能体的 Skill 正文，避免首次使用时额外读取，同时不改变普通可用 Skill 的语义。

## 需求

### 需求 1 - 声明与校验

**用户故事：** 作为 Solution 作者，我想显式选择预加载 Skill，以便只为关键规则占用上下文。

#### 验收标准

1. 当 `role.yaml` 声明 `prefill_skills` 时，系统应按首次出现顺序去重。
2. 当预加载项不属于该角色的 `local_skills`、角色 `imported_skills` 或 Solution 共享 `imported_skills` 时，Solution 加载应明确失败。
3. 未声明预加载时，现有 Skill catalog 和读取流程应保持不变。

### 需求 2 - 生命周期与降级

**用户故事：** 作为智能体，我想在首次 loop 获得关键 Skill 正文，并在历史恢复后保持一致。

#### 验收标准

1. 每个预加载 Skill 应成为独立的 `skill-prefill/<id>` Context，策略为 `once`。
2. session setup snapshot 应固定预加载集合，父、子 Agent 使用同一配置和 Skill 文件快照。
3. 缺失、读取失败、单项超过 20000 字符或总量超过 60000 字符时，该来源应返回可诊断错误，其他 Context 继续装配。

