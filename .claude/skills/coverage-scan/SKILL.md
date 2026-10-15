---
name: coverage-scan
description: "做任何 feature 改动前必读。列出本仓库容易漏的调用入口、消费方链路和输入形态采样方式。新增或修改守卫 / 参数 / 字段 / 事件形状 / 工具名，或处理 URL / 路径 / 名字 / ID / 历史数据时使用。"
user-invocable: true
---

# 改动前的覆盖面自查

编码前把三件事枚举清楚。**用 grep 和真实数据采样，不要靠想象。**

## 1. 谁调用它

本仓库容易漏的入口：

- REST 与 Socket.IO 是**两条独立路径**
- 启动恢复（`server/src/blade_agent/server/app.py`）不经过任何路由
- 后台 worker（`scheduler.py`）直接操作数据
- 智能体固定在 sandbox 运行；daemon 只提供远程电脑工具，修改时区分这两条能力链
- 前端保存的直接 URL 会绕过列表页入口

## 2. 谁消费它

- 生成的 REST 类型：`cd web/packages/agent-client && pnpm gen:types:check`（CI 会跑）
- 两个 SDK：`web/packages/agent-client/src/`、`agent-kit-python/src/blade_agent_kit/payloads.py`
- 聊天运行时共用 `agent-client` 的 `AgentSession`/`SessionHub`，聊天面板、消息列表和富输入共用 `agent-react`；内置 Web 的 `apps/web/src/agent/chat-host/` 是宿主适配，另有 Web 专属卡片/helper，不能按“两套完整聊天 UI”估算消费者（迁移证据：`docs/specs/260924-frontend-refactor/summary.md`）
- 同一共享能力有三类宿主：内置 Web、`browser-extension/src/sidepanel/chat-surface.tsx`、嵌入式 `<blade-chat>`。扩展已直接导入 `@blade-hq/agent-client` / `@blade-hq/agent-react`，不再通过 `#blade-agent-ui` / `@/` 编译 Web 源码；检查各宿主的发送参数、控制权和生命周期接线。扩展 Tailwind 扫描由 `src/sidepanel/sidepanel-app.css` 的 `@source` 声明（侧栏、`agent-react/src`、`ui/src`）；新 UI 来自未扫描位置时不会报错，但 CSS 类不生成
- 流式与历史**两条通道**
- 提示词和 Skill 文档里写死的工具名
- 测试断言

## 3. 输入有哪些形态

查真实数据（`workspace/.sessions.db`、会话 JSONL），不要凭空列举。
每种形态的结论只有两个：**支持**，或者**明确报错**。

---

写完之后再过一遍时序：停止 / 取消、重启恢复、组件卸载、加载态竞态、同会话并发、部分失败回滚。

> 依据：3322 条历史 review 意见的全量归因显示，约 72% 本可在编码前发现；上面三类合计占中等 feature PR 意见的 57%。
