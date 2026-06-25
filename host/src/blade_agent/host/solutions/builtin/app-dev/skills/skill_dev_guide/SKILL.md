---
name: Skill开发指南
description: >-
  当需要创建、改造或优化 skill，并为智能体提供可复用业务流程、工具能力或子技能组合时使用
---

# Skill 开发指南

Skill 是给智能体使用的业务能力说明。编写时只描述稳定的业务流程、输入输出、工具入口和依赖条件，不暴露 Blade Agent 的内部加载方式、缓存路径、兼容逻辑或运行时实现。

## 1. Skill 标准

`SKILL.md` 必须包含 YAML frontmatter：

```yaml
---
name: 技能名称
description: >-
  当用户需要完成某类业务任务时使用
---
```

正文必须包含：

- `## 何时使用`：说明触发场景和不适用场景。
- `## 执行流程`：用 Mermaid flowchart 描述主流程，并配合简短步骤说明。

建议包含：

- `## 输入要求`：列出用户需要提供的文件、字段、上下文或确认项。
- `## 输出要求`：说明最终产物、格式、验收口径。
- `## 工具与环境变量`：说明依赖的 MCP stdio 工具和配置项。
- `## 引用的 Skill`：列出需要组合使用的 Hub Skill。

## 2. 工具提供方式

推荐通过 MCP stdio 为 Skill 提供工具能力。

- 简单工具：将可执行的 MCP stdio server 放在 Skill 目录中，并在 `SKILL.md` 里写清楚启动命令、工具名称、输入参数和输出含义。
- 复杂工具：如果依赖外部服务，可以由 MCP stdio server 封装 HTTP、数据库或第三方 API；Skill 只声明对外工具契约、认证要求和错误处理方式。
- 不要在 Skill 文档里写平台内部实现细节，例如加载顺序、缓存目录、会话路径、运行时注入方式或临时兼容机制。

## 3. 环境变量

如果 MCP stdio 工具运行前需要用户提供配置，应在 `SKILL.md` 中声明：

- 需要配置什么。
- 配置用于哪个工具或业务步骤。
- 缺失时智能体应该如何向用户说明。
- 可选的最小校验方式。

不要把真实密钥、账号密码或私有 token 写进 Skill。执行前如果发现必要配置缺失，智能体应停止执行并向用户请求补充。

## 4. Skill 引用与检索

Skill 可以用双方括号引用 Hub 上的其它 Skill：

```markdown
[[org/skill-name]]
```

当业务流程依赖另一个可复用能力时使用引用。智能体在执行当前 Skill 时，应读取相关引用 Skill，理解其流程和工具契约后再继续。

## 5. 发布流程

将 Skill 写入当前工作区的 `skill_data/` 后，可以通过 Blade CLI 发布到 Skill Hub：

```bash
blade skill orgs
blade skill publish --org <org-id>
```

`--org` 填 Skill Hub 的组织 ID，例如 `blade`。如果不确定可发布到哪些组织，先运行 `blade skill orgs`，使用返回列表里的 `id`，不要使用展示名。

发布前应确认：

- `SKILL.md` 已包含真实的 `name` 和 `description`，没有占位内容。
- `何时使用`、`执行流程` 和 Mermaid flowchart 已完整。
- MCP stdio 工具、环境变量和引用 Skill 已在文档中说明。
- 不包含真实密钥、临时文件或平台内部实现说明。

## 6. 示例

成熟 Skill 示例见 `examples/mortgage_calculation/SKILL.md`。该示例展示如何把房贷计算流程写成业务 Skill，并通过 MCP stdio 工具承接确定性计算。
