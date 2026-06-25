---
name: AgentNativeApp开发指南
description: >-
  当需要开发带独立业务界面并接入 Blade Agent 会话、聊天、skill、产物展示或页面通信能力的 Agent Native App 时使用
---

# Agent Native App 开发指南

Agent Native App 是把业务界面、智能体会话、工具能力和产物展示组合在一起的应用。开发时围绕公开 SDK、页面通信协议、业务布局和产物契约设计。

单个 Skill 的写法参考 [[Skill开发指南]]。

## 1. 开发边界

Agent Native App 涉及四个部分：

```mermaid
flowchart LR
  F[Frontend\n业务界面 + ChatView] -->|Agent Kit SDK\nbaseUrl = BA 后端 origin| BA[BA 后端\n智能体运行引擎]
  F -->|业务 API| B[Backend\n业务数据 / 权限 / 持久化]
  BA -->|加载和调用| S[Skill\n行为规范 / 小模型算法能力 / 工具流程]
  S -->|按需读取业务数据| B
  S -->|session 文件 / _meta.ui / _meta.bridge| BA
  BA -->|流式消息 / 产物事件| F
```

开发时通常拆成 Skill、Backend、Frontend 三部分并行推进；BA 后端作为平台运行引擎，由 Agent Kit SDK 连接。

| 模块 | 负责什么 | 主要产出 |
| --- | --- | --- |
| Skill | 规范智能体行为，并提供小模型算法能力、工具流程和产物生成逻辑 | `SKILL.md`、MCP stdio 工具、结构化输出、session 文件 |
| Backend | 业务数据、权限、持久化、领域 API | 业务 API、数据库表、文件服务 |
| Frontend | 用户交互、布局、状态展示、产物预览 | 业务页面、`ChatView` 接入、过程数据和产物渲染 |

三部分先约定输入输出，再各自实现：

- Skill 约定智能体应该如何工作，以及需要哪些业务上下文，例如选中客户、地图范围、合同版本、筛选条件。
- Skill 约定提供哪些算法小模型能力，例如评分、分类、抽取、生成、比对、预测或校验。
- Backend 约定业务数据怎么读取和保存，例如客户详情 API、报告列表 API、文件下载 API。
- Frontend 约定用户在哪里选择对象、怎么把上下文交给智能体、怎么展示过程数据和最终产物。

Skill 可以先用 mock 输入和本地 MCP stdio 工具验证行为规范与算法能力；Backend 可以先实现数据和权限接口；Frontend 可以先用假数据完成布局和交互。三者通过稳定的 schema、文件路径和业务 action 对齐，不需要等某一层完全完成后再开发下一层。

## 2. 布局方式

开发前先选择布局。聊天窗口应服务于业务界面，而不是替代整个应用。

向用户解释或确认布局选择时，可以引用示例图：

- 布局 A 示例图：`examples/img/layout-A.png`
- 布局 B 示例图：`examples/img/layout-B.png`

如果用户还没有明确选择布局，先用这两张图说明差异，再询问更适合哪一种。

### 布局 A：业务模块 + 聊天窗口

适合已有明确业务主界面的应用，AI 是辅助入口。

典型结构：

- 左侧或主区域：业务模块，例如地图、表格、看板、表单、工单或业务记录。
- 右侧：聊天窗口，负责解释、问答、生成建议和执行任务。

适用场景：

- 地图研判。
- CRM 客户管理。
- 审批、法务、财务工作台。
- 智能客服。
- 数据表格分析。

设计要求：

- 页面应把当前选中对象、筛选条件、用户操作或错误上下文显式交给智能体。
- 智能体结果应能回到业务区域，例如标注地图、填充表单、打开记录或刷新建议列表。
- 聊天窗口只承载协作，不替代业务主界面。

### 布局 B：三栏流程工作台

适合智能体主导流程，用户需要复核过程数据和最终产物的应用。

典型结构：

- 左栏：用户交互、智能体解释、用户确认。
- 中栏：过程数据、步骤状态、可复核中间结果。
- 右栏：最终产物或当前最重要成果。

适用场景：

- 报告生成。
- 投标文件生成。
- 合同审查。
- 数据分析过程复核。
- 推演和仿真。

设计要求：

- 中栏必须展示可复核的过程数据，不只展示“处理中”状态。
- 右栏优先展示文件、图表、预览或结构化产物。
- 中栏和右栏的数据来源应来自稳定产物或应用状态。

## 3. SDK 接入

React 应用使用 `@blade-hq/agent-kit` 接入 Blade Agent。

```tsx
import "@blade-hq/agent-kit/style.css"
import { ChatView } from "@blade-hq/agent-kit/chat"
import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"

const client = bootstrapBladeClient({
  baseUrl: bladeAgentOrigin,
  token: () => getBladeToken() || undefined,
})

export function AgentPanel({ sessionId }: { sessionId: string }) {
  return (
    <BladeClientProvider client={client}>
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <ChatView sessionId={sessionId} />
      </div>
    </BladeClientProvider>
  )
}
```

接入规则：

- `baseUrl` 填 Blade Agent 后端 origin，例如 `https://agent.example.com`。
- token 可以来自宿主应用登录态、用户配置或后端下发。
- 同域登录场景可以依赖 cookie，不传 token。
- 业务 Backend 使用自己的 API client；不要把业务 API base URL 传给 Blade Agent client。
- `ChatView` 外层必须是可收缩的 flex 容器，包含 `min-h-0` 和 `overflow-hidden`。
- 多 session 应用切换会话时，要同步 SDK 的 active session。

如果不使用完整 `ChatView`，可以用 `useChat(sessionId)` 或 `BladeClient` 自行渲染界面。

## 4. Session 与 Skill

Agent Native App 通常需要维护一个 Blade Agent session：

1. 从 URL、应用状态或后端记录恢复 session。
2. 没有 session 时创建新 session。
3. 将 session id 写入 URL 或应用状态，保证刷新后可恢复。
4. 如果应用依赖专属 Skill，按 [[Skill开发指南]] 编写并发布到 Skill Hub，再在会话中引用或安装。
5. 应用读取 session 产物或监听产物变化，刷新业务界面。

session id 应作为应用工作上下文的一部分保存。刷新页面后，用户应该能回到同一个工作上下文。

## 5. 页面与智能体通信

页面和智能体之间需要传递上下文或触发页面动作时，使用 `__bladeBridge` 消息信封。

典型例子：

- 地图应用中，用户圈选了几个城市后点击“让 AI 分析”，页面需要把城市 ID、名称和当前筛选条件传给智能体。
- 表格应用中，用户选中了几条客户记录后询问“这些客户优先跟进谁”，页面需要把选中行的数据传给智能体。

### 页面给智能体上下文

当业务页面和 `ChatView` 在同一个 React 应用里，直接使用 SDK 的 dispatch helper：

```tsx
import {
  resourceBridgeDispatch,
  useChatStore,
  useSessionStore,
  type ResourceBridgeAction,
} from "@blade-hq/agent-kit/react"

function dispatchToAgent(sessionId: string, action: ResourceBridgeAction, payload?: unknown) {
  const activeSessionId = useSessionStore.getState().activeSessionId
  const isStreaming = useChatStore.getState().isStreaming[sessionId] === true

  resourceBridgeDispatch({
    sessionId,
    activeSessionId,
    isStreaming,
    action,
    payload,
  })
}

export function askAgentToAnalyzeSelection(sessionId: string, selection: unknown) {
  dispatchToAgent(sessionId, "addContext", {
    label: "当前选中对象",
    content: JSON.stringify(selection, null, 2),
  })
  dispatchToAgent(sessionId, "appendInput", { text: "请分析当前选中对象，并给出下一步建议。" })
  dispatchToAgent(sessionId, "sendMessage")
}
```

常用动作：

- `addContext`：追加业务上下文。
- `appendInput`：向输入框追加文本。
- `sendMessage`：发送当前输入。

如果业务页面是嵌入在 Blade Agent 里的 iframe 或 resource 页面，使用 `postToParent` 发送 bridge 信封：

```ts
import { postToParent, type BladeBridgeEnvelope } from "@blade-hq/agent-kit/react"

const envelope: BladeBridgeEnvelope = {
  __bladeBridge: true,
  direction: "host-to-agent",
  action: "addContext",
  payload: {
    label: "当前选中客户",
    content: JSON.stringify(selectedCustomers, null, 2),
  },
}

postToParent(envelope)
```

### 智能体驱动页面动作

当智能体工具结果需要触发页面动作时，使用 `_meta.bridge` 返回结构化动作：

```json
{
  "result": "已生成地图标注建议",
  "_meta": {
    "bridge": {
      "action": "map.highlight",
      "payload": {
        "cityIds": ["hangzhou", "ningbo"]
      }
    }
  }
}
```

页面只解释自己约定的业务动作，例如 `map.highlight`、`crm.openRecord`、`contract.compareVersions`。核心业务行为由结构化动作和产物状态驱动。

同一个 React 应用内可以用 `subscribeBladeBridge` 订阅智能体发回的页面动作：

```tsx
import { subscribeBladeBridge } from "@blade-hq/agent-kit/react"
import { useEffect } from "react"

useEffect(() => {
  return subscribeBladeBridge((envelope) => {
    if (envelope.direction !== "agent-to-host") return
    if (envelope.action === "crm.highlightCustomers") {
      highlightCustomers(envelope.payload)
    }
  })
}, [])
```

如果业务页面运行在 iframe 或 resource 页面里，仍使用 `postToParent` 把动作交给宿主页面。

## 6. 产物展示

先区分产物类型，再选择承载方式。聊天文本适合解释结论，不适合作为页面刷新后的唯一数据源。

| 产物类型 | 推荐承载方式 | 页面怎么用 |
| --- | --- | --- |
| 最终成果，例如报告、合同、图表、表格、图片、文档 | session 文件 | 右栏按文件路径或文件 ID 预览；页面刷新后重新读取同一个文件 |
| 过程数据，例如分析步骤、候选方案、检查项、评分明细 | 结构化 JSON 文件或应用自己的状态 API | 中栏按固定 schema 渲染；用户可以复核每一步数据 |
| 一次性可视化，例如工具生成的图表、地图片段、HTML 预览 | `_meta.ui` | SDK 按 `target: "inline"` 或 `target: "preview"` 渲染 |
| 页面动作，例如高亮地图区域、打开客户记录、切换合同版本 | `_meta.bridge` | 页面监听 action，执行对应业务动作 |
| 解释性回答 | 普通 assistant 文本 | 只用于阅读，不作为业务状态来源 |

工具返回可视化 UI 时，使用 SDK 公开的 `UiMeta` 类型约束结构：

```ts
import type { UiMeta } from "@blade-hq/agent-kit/react"

const preview: UiMeta = {
  target: "preview",
  title: "客户优先级矩阵",
  height: 640,
  resourceUri: "/api/previews/customer-priority.html",
}
```

工具需要驱动页面动作时，返回 `_meta.bridge`；页面接到 action 后更新自己的业务界面：

```json
{
  "result": "已标注高优先级客户",
  "_meta": {
    "bridge": {
      "action": "crm.highlightCustomers",
      "payload": {
        "customerIds": ["c_001", "c_014"]
      }
    }
  }
}
```

三栏布局里，中栏优先读取过程数据的结构化状态，右栏优先读取最终文件或 `_meta.ui` 预览。这样用户刷新页面后，仍能看到同一个过程数据和同一个最终产物。

## 7. 接口边界

Agent Native App 的代码边界应保持清晰：

- Skill 不直接承担业务后端职责；它规范智能体行为，并通过 MCP stdio 工具、Backend API 或页面传入的上下文提供算法能力。
- Backend 不承担智能体推理流程；它提供业务数据、权限、持久化和文件服务。
- Frontend 不把聊天文本当业务状态；它使用结构化状态、session 文件或工具返回的 `_meta` 数据刷新界面。
- Blade Agent 会话、聊天、文件、skills 和 socket 能力通过 `@blade-hq/agent-kit` 访问 BA 后端。
- 业务应用自己的后端能力使用业务 API client，可以是自己的 `/api` 路径或独立 origin。
- 如果 Frontend 同时访问 BA 后端和业务 Backend，用两个明确命名的 client 或 base URL 区分。
- 页面通信使用约定好的业务 action，例如 `map.highlight`、`crm.openRecord`、`report.previewReady`。
- 模板特有规则写入模板自己的开发说明，例如固定目录、启动命令或应用后端地址。

## 8. 验证清单

- Skill、Backend、Frontend 的输入输出 schema 已明确。
- Skill 能在 mock 输入下独立跑通行为规范、核心算法或产物生成。
- Backend API 能独立返回前端和 Skill 需要的业务数据。
- Frontend 能在假数据下完成布局、选择对象、过程展示和产物预览。
- 页面刷新后能恢复 session。
- `ChatView` 能加载历史、发送消息、接收流式输出。
- token 获取方式清楚，源码里没有硬编码密钥。
- 业务页面能把选中对象或当前状态发送给智能体。
- 智能体产物能刷新业务区域或右侧产物区域。
- 三栏布局中，中栏有可复核过程数据，右栏有稳定产物。
- 页面核心业务行为由结构化状态或 bridge action 驱动。
- 应用自有 API 与 Agent Kit SDK 调用边界清楚。
