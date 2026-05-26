# 需求文档

## 简介

Solution v3 将 Solution 包级配置与 BizRole 运行配置拆开。Solution 只描述业务包与默认值；每个 BizRole 使用自己的 `role.yaml` 描述版本、布局、初始消息与可用技能。

## 关键决策

- **D-01**: `manifest_version: 3` 使用 `roles/<role_id>/role.yaml` 作为 BizRole 运行配置来源。
- **D-02**: v3 中 `solution.yaml` 的 `roles` 只允许 role id 列表。
- **D-03**: v3 中 BizRole 使用 `local_skills` 引用 `solution/skills/<skill_id>`，使用 `imported_skills` 引用 Skill Registry。
- **D-04**: v3 不再支持 `roles/<role_id>/skills` 目录；v1/v2 保持兼容。
- **D-05**: `role.layout_type` 覆盖 `solution.layout_type`；运行时有效 layout 需要随 session setup 快照保存。

## 需求

### 需求 1 - Solution v3 角色配置

**用户故事：** 作为 Solution 作者，我希望每个 BizRole 有独立版本和运行配置，以便一个 Solution 包内不同角色可以独立演进。

#### 验收标准

1. 当 `solution.yaml` 声明 `manifest_version: 3` 时，如果 `roles` 包含 `sf_prd`，那么系统应该读取 `roles/sf_prd/role.yaml`。
2. 当 v3 的 `role.yaml` 缺少 `id`、`name` 或 `version` 时，系统应该在加载 Solution 时失败。
3. 当 v3 的 `role.yaml` 中 `id` 与目录名或 `solution.yaml.roles` 不一致时，系统应该在加载 Solution 时失败。
4. 当 v3 role 声明 `layout_type` 时，系统应该使用 role layout 覆盖 solution 默认 layout。

### 需求 2 - 角色技能引用

**用户故事：** 作为 Solution 作者，我希望将可复用技能统一放在 Solution 下，再由 BizRole 引用，以便多个角色共享同一份技能。

#### 验收标准

1. 当 v3 role 声明 `local_skills` 时，系统应该从 `solution/skills/<skill_id>` 复制对应技能到 session skill 快照。
2. 当 v3 role 声明 `imported_skills` 时，系统应该继续从 Skill Registry 复制对应技能到 session skill 快照。
3. 当 v3 role 声明不存在的 `local_skills` 时，系统应该加载失败。
4. 当 v3 role 目录存在 `skills/` 子目录时，系统应该加载失败并提示迁移到 `solution/skills`。

