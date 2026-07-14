# 技术设计

## 架构概览

本次修复沿用现有 BA 分层，不新增跨层状态源：鉴权判定在 server 层完成并持久化到 `user_admins`；标题生成由 host 层使用会话模型配置执行；软件工厂页面以 URL 作为页面级状态源；统一 Composer 只增加业务无关的右侧扩展槽；项目初始化反馈由已有 session、connection、chat store 派生；选择题仍由 Agent Kit 负责协议解析和展示。

```mermaid
flowchart LR
    Claims[BO OAuth claims] --> AdminPolicy[管理员 claims 兼容策略]
    AdminPolicy --> UserAdmins[(user_admins)]
    UserAdmins --> Me[/api/auth/me]
    UserAdmins --> AdminAPI[/api/admin/model-config]

    FactoryRoute[软件工厂 URL] --> FactoryPage[AppDevPage]
    FactoryPage --> ChatInput[统一 ChatInput]
    ChatInput --> Session[目标项目会话]
    Session --> InitState[初始化阶段反馈]
    Session --> AskUser[选择题实时与历史渲染]
```

## 管理员策略

新增纯函数识别平台管理员 claims，兼容：

- `is_admin is True`；
- `role` 为 `admin` / `superadmin`；
- `roles` 为字符串、字符串数组或对象数组时包含上述角色。

`ensure_admin_from_env_or_bootstrap` 接收 `platform_admin`，优先幂等写入 `source=oauth`，随后保留环境变量与 bootstrap 逻辑。三类来源取并集；已经写入的管理员不会因后续 claims 缺失而被撤销。

## 标题生成

标题请求使用 `session_config.model` 对应的 profile，而不是 Engine 启动时的默认 profile。请求异常时记录 session/model/异常类型，同时继续返回首条用户消息截断得到的默认标题。现有索引写入、手动改名并发保护和刷新保护保持不变。

## 路由设计与 TanStack Router 评估

目标 URL：

```text
/projects
/projects/list
/projects/templates
/projects/templates/:templateId
```

当前 Web 有约 40 个文件直接调用 Wouter hooks，且路由解析同时承担会话激活、旧 URL 兼容和 Solution 跳转。一次性迁移会把本 Issue 的局部修复扩大为全站导航重写，难以在同一 PR 中对所有深链、OAuth returnTo、历史回放和旧链接完成充分验证。

因此采用分阶段策略：

1. 本 PR 先让软件工厂页面级状态完全 URL 化，并在模块内处理无效模板。
2. 后续建立 TanStack Router 根路由和鉴权上下文，先迁移 `/projects` 模块。
3. 再迁移 `/p`、`/sol` 和 `/chat`，最后移除 Wouter 兼容入口。

这项结论明确拒绝“只替换依赖、页面仍用 useState”的伪迁移。TanStack Router 的依赖引入应与首个完整模块迁移同 PR 发生，避免长期双 Router。

## Composer 扩展接口

在共享 `ChatInput` 增加可选 `slotBeforeSend`，位置固定在帮助按钮与发送按钮之间。组件不理解项目概念；软件工厂注入项目选择器，并通过已有 `ensureSession` 在附件上传前创建目标会话，通过 `onSend` 使用同一 `targetSessionId` 发送内容和模型覆盖。

## 初始化状态

项目 `SessionPreview` 根据以下已有信号派生 UI：

```text
activeSession 未同步 → 正在加载会话
connection != connected → 正在连接智能体
无消息且已提交初始化请求 → 正在等待首个响应
isStreaming 且未收到可见内容 → 智能体正在准备回复
有消息 → 正常 ChatView
```

等待计时只影响文案和操作入口，不改变后端会话状态。错误继续复用 session error store。

## 选择题降级

`AskUserQuestion` 只要能解析出问题数据就立即渲染；回答能力由 `awaiting_answer + callback + waiting_for_input` 单独控制。解析失败时渲染显式错误卡片，展示“交互内容不兼容”和工具调用 ID，便于从日志和历史定位。

## 测试策略

- Python：管理员 claims 组合、bootstrap 并集、会话模型 profile、标题失败日志与默认标题。
- Agent Kit：选择题 schema 容错与不兼容诊断的纯逻辑测试。
- Web：TypeScript 与 Biome 覆盖路由参数、Composer 扩展槽和初始化状态派生。
- 全量：`uv run pytest`、Ruff、Web lint/typecheck/test/build。

## 安全考虑

- 只有明确的布尔 `true` 或受控角色名可提升权限；字符串 `"true"` 不作为管理员声明。
- 管理员提升持久化走现有唯一键和事务锁，不改变 bootstrap 并发保障。
- 模板 ID 必须经现有模板集合解析，不把参数拼入文件路径。
- Composer 附件继续使用 Agent Kit 的鉴权上传接口和大小校验。

