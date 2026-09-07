# 技术设计

## 架构概览

前端新增一个由桌面侧栏和移动端抽屉共用的 `CreateChatProjectDialog`。组件只通过现有 `chatProjectsApi` 创建项目，不新增 API，也不改变鉴权链路。

Host 将项目指令从工作区说明文件的 inline fallback 中拆出，注册为独立的 `agent-instructions-chat-project` Context contribution。Skill catalog、项目指令、工作区说明由 Prompt Registry 分别组装，再由既有 ContextProjector 统一发布、保留或移除。

```mermaid
flowchart LR
  UI[桌面或移动端入口] --> Dialog[创建项目窗口]
  Dialog --> API[ChatProjectsResource]
  DB[项目指令] --> ProjectContext[项目指令 Context]
  Skills[会话 Skill 快照] --> SkillContext[Skill catalog Context]
  Files[说明文件] --> WorkspaceContext[工作区说明 Context]
  ProjectContext --> Projector[ContextProjector]
  SkillContext --> Projector
  WorkspaceContext --> Projector
```

## 数据与接口

- 继续使用 `POST /api/chat-projects` 的 `{ name, instructions? }` 请求，不新增字段。
- `AssembleContext` 增加只读的 `project_instruction` 输入，值为项目 ID 与指令文本。
- 新 Context 使用稳定身份 `kind=agent-instructions`、`key=chat-project`。稳定 key 使会话移出项目、切换项目或清空指令时仍能由同一 contribution 正确替换或移除旧快照；项目 ID 放入 source data 供诊断，不改变模型可见正文。
- 不修改历史数据和数据库；旧的 `agent-instructions-workspace` 身份改为条件迁移 contribution：工作区扫描失败时返回 `Unavailable` 保留旧快照，扫描成功时返回 `Absent` 撤回旧混合快照。纯工作区文件由新的 `agent-instructions-workspace-files` contribution 和 `workspace-files` key 发布；项目指令使用独立的 `chat-project` contribution 和 key。

## 失败与兼容

- 创建失败保留表单内容，用户可以直接重试；列表刷新失败不把已经成功创建的项目误报为创建失败。
- 项目指令不再依赖说明文件发现，因此说明文件临时不可用时不会吞掉数据库指令。
- Skill catalog 保持原有独立来源和离线降级语义，不新增 Hub 网络依赖。
- 新 Context 仍走标准实时事件与 REST 历史投影链路，不新增前端事件分支。

## 测试策略

- Host 测试构造说明文件发现失败，同时断言项目指令与 Skill catalog 都为 `Present`，工作区说明为 `Unavailable`。
- 前端执行 TypeScript typecheck，并检查两个入口都只打开共享 Dialog。
- 相关 Host 测试验证 Context 组装与投影行为。

## 安全考虑

- 前端继续通过 `BladeClient` 薄封装调用后端，保持 bearer token 行为。
- 项目指令仅从后端已按当前用户校验的项目读取；不放入 system prompt，也不拼接用户输入。
- 不引入外部 CDN 或联网资源。
