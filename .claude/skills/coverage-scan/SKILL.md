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
- daemon 与 sandbox 是**两个 runtime**
- 前端保存的直接 URL 会绕过列表页入口

## 2. 谁消费它

- 生成的 REST 类型：`cd web/packages/agent-client && pnpm gen:types:check`（CI 会跑）
- 两个 SDK：`web/packages/agent-client/src/`、`agent-kit-python/src/blade_agent_kit/payloads.py`
- 聊天 UI 有**两份平行实现**：`apps/web/src/agent/components/chat/` 与 `packages/agent-react/src/components/`，一批同名组件各自演进；内置 Web 已开始引用 `@blade-hq/agent-react` 但收敛未完成（#1597）
- `apps/web/src/agent/` 还有**第三个消费者**：`browser-extension` 用 `#blade-agent-ui`（映射 `src/agent/`）和 `@/`（映射 `apps/web/src/`）两个别名直接编译这棵源码树（#2734 起 `@/` 也可用）。别名之外只按物理路径解析 bare 依赖，宿主 App 里其余的路径写法在扩展里会挂；**Tailwind 也只扫描 `agent/`、`components/ui/`、`agent-react/src`**（`agent/style.css` 的 `@source`），新 UI 从别处取样式类不会报错，只是那些类的 CSS 不生成
- 流式与历史**两条通道**
- 提示词和 Skill 文档里写死的工具名
- 测试断言

## 3. 输入有哪些形态

查真实数据（`workspace/.sessions.db`、会话 JSONL），不要凭空列举。
每种形态的结论只有两个：**支持**，或者**明确报错**。

---

写完之后再过一遍时序：停止 / 取消、重启恢复、组件卸载、加载态竞态、同会话并发、部分失败回滚。

> 依据：3322 条历史 review 意见的全量归因显示，约 72% 本可在编码前发现；上面三类合计占中等 feature PR 意见的 57%。
