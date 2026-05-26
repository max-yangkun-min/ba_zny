# 技术设计

## 架构概览

Solution v3 将 manifest 拆为两层：

```text
solution.yaml                    # Solution 包级信息和默认值
skills/<skill_id>/SKILL.md       # Solution 本地可复用技能
roles/<role_id>/role.yaml        # BizRole 运行配置
roles/<role_id>/AGENTS.md.j2     # BizRole prompt
roles/<role_id>/init/run.sh      # BizRole 初始化脚本
```

## manifest 结构

`solution.yaml`:

```yaml
id: software_factory
name: 软件工程工作台
manifest_version: 3
version: 0.3.0
layout_type: default
skill_tools_enabled: true
roles:
  - sf_prd
  - sf_ui_design
```

`roles/sf_prd/role.yaml`:

```yaml
id: sf_prd
name: PRD 需求设计师
version: 0.3.0
description: 以产品经理视角梳理功能需求与业务流程
layout_type: default
initial_mode: executing
initial_message: 请描述你要设计的产品功能。
local_skills:
  - prd_writer
imported_skills: []
```

## 数据模型

- `BizRole` 新增 `version`、`layout_type`、`initial_mode`、`initial_message`、`local_skills`、`imported_skills`。
- `Solution` 继续保留包级默认字段；新增方法计算 role effective 值。
- v1/v2 role 继续由 `solution.yaml.roles[]` 构造，兼容旧目录中的私有 `roles/<id>/skills`。
- v3 role 必须来自 `role.yaml`。

## 同步流程

创建 Solution session 时：

1. 解析当前 BizRole。
2. 复制 `role.local_skills` 指向的 `solution/skills/<id>`。
3. 复制 `role.imported_skills` 指向的 Skill Registry 技能。
4. 对 v1/v2 兼容复制 `roles/<id>/skills`。
5. 复制冲突直接报错。

## 安全考虑

- v3 `local_skills` 只能引用相对 skill id，禁止绝对路径和 `..`。
- role 文件解析使用 `yaml.safe_load`。
- prompt 仍使用现有 Jinja2 `StrictUndefined` 与禁用 include 的策略。

## 测试策略

- manifest 单元测试覆盖 v3 role 解析、非法 role 形态、layout 覆盖与技能引用校验。
- session 创建测试覆盖 `skill_editor` v3 本地技能同步。
- registry 测试覆盖 v3 禁止 `roles/<id>/skills`。
- 路由测试覆盖 role layout/initial message 字段输出。

