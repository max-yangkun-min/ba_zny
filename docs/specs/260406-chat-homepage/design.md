# 技术设计

## 架构概览

在 wouter 路由层面区分两种视图：

```
/ → Redirect → /chat
/chat (无 sessionId) → HomePage（新组件，两面板，无 GlobalHeader）
/chat/:sessionId → ChatRouteBridge + AppShell（现有三面板 + GlobalHeader）
/skill_creator → 现有页面（不改动）
```

```mermaid
graph TD
    A["App.tsx 路由"] --> B{"路径判断"}
    B -->|"/"| C["Redirect → /chat"]
    B -->|"/chat"| D["HomePage 新组件"]
    B -->|"/chat/:id"| E["ChatRouteBridge → AppShell"]
    B -->|"/skill_creator"| F["现有页面"]
    
    D --> G["HomeSidebar"]
    D --> H["HomeContent"]
    
    H --> I["时间问候语"]
    H --> J["HomeInput 简化输入框"]
    H --> K["快捷场景卡片"]
    
    J -->|"发送消息"| L["createSession → navigate(/chat/:id)"]
    
    E -->|"同步 sessionId → store"| M["AppShell 现有布局"]
```

## 需要修改/新建的文件

### 修改的文件

| 文件 | 改动说明 |
|------|---------|
| `web/apps/web/src/App.tsx` | 添加 `/chat`、`/chat/:sessionId` 路由，`/` 重定向 |
| `web/packages/core/src/stores/session-store.ts` | 新增 `clearActiveSession()` action |
| `web/apps/web/src/pages/SkillCreatorPage.tsx` | 更新返回首页链接 `/` → `/chat` |
| `web/apps/web/src/pages/SkillTestPage.tsx` | 更新返回首页链接 `/` → `/chat` |

### 新建的文件

| 文件 | 说明 |
|------|------|
| `web/apps/web/src/pages/HomePage.tsx` | 首页容器，两面板布局 |
| `web/apps/web/src/components/home/HomeSidebar.tsx` | 首页侧边栏（导航+历史+用户） |
| `web/apps/web/src/components/home/HomeContent.tsx` | 首页主内容区（问候+输入+卡片） |
| `web/apps/web/src/components/home/GreetingHeader.tsx` | 时间感知问候语组件 |
| `web/apps/web/src/components/home/QuickScenarioCards.tsx` | 快捷场景卡片 |
| `web/apps/web/src/components/home/HomeInput.tsx` | 首页专用简化输入框 |
| `web/apps/web/src/components/layout/ChatRouteBridge.tsx` | 路由参数 → store 同步桥接 |

## 核心设计决策

### 1. 路由 ↔ Store 同步（ChatRouteBridge）

**单一事实来源：URL 参数是权威的**，store 跟随 URL 同步。

```tsx
// ChatRouteBridge.tsx
function ChatRouteBridge({ sessionId }: { sessionId: string }) {
  const setActiveSession = useSessionStore(s => s.setActiveSession)
  const activeSessionId = useSessionStore(s => s.activeSessionId)
  const [, navigate] = useLocation()

  useEffect(() => {
    if (sessionId !== activeSessionId) {
      setActiveSession(sessionId).catch(() => {
        // sessionId 无效或已删除，回退到首页
        navigate("/chat", { replace: true })
      })
    }
  }, [sessionId])

  if (sessionId !== activeSessionId) return <LoadingSpinner />
  return <AppShell />
}
```

同时需在 `session-store.ts` 新增 `clearActiveSession()`：
- 置 `activeSessionId = null`
- 通知 socket 取消订阅
- HomePage 进入时调用

### 2. 路由结构（wouter）

```tsx
// App.tsx MainApp 内
<Switch>
  <Route path="/chat/:sessionId">
    {({ sessionId }) => <ChatRouteBridge sessionId={sessionId} />}
  </Route>
  <Route path="/chat" component={HomePage} />
  <Route path="/skill_creator" component={SkillCreatorPage} />
  {/* 其他现有路由 */}
  <Route>
    <Redirect to="/chat" />
  </Route>
</Switch>
```

注意：`/chat/:sessionId` 必须在 `/chat` 之前定义，wouter 按顺序匹配。

### 3. HomePage 布局

两面板，不使用 react-resizable-panels：

```
┌──────────────┬─────────────────────────────────────┐
│ HomeSidebar  │         HomeContent                 │
│ (240px固定)  │   (flex-1, 垂直居中)                 │
│              │                                      │
│ ⚡ Blade     │      ⚡ 品牌图标                     │
│              │   下午好，需要我帮你处理什么？          │
│ ■ 对话       │   选择下方场景快速开始...              │
│ ◇ 创建技能   │                                      │
│              │   [────输入框────]                    │
│ History      │   📎附件 💡规划模式   MiniMax  ⬆     │
│ · 合同风险.. │   Enter发送  @引用文件  /技能          │
│ · Q3营收..   │                                      │
│              │   [合同审查][数据分析][报告撰写]...    │
│              │                                      │
│ 👤 刘扬      │                                      │
└──────────────┴─────────────────────────────────────┘
```

设计原型：Pencil 文件 `/Users/yangliu35/Documents/Pencil/BladeAI/studio.pen`，节点 ID `Efx8L`

### 4. 首页输入框（HomeInput）

**不复用 ChatInput**，而是新建一个简化的 `HomeInput` 组件。原因：
- ChatInput 深度耦合 activeSessionId（文件补全、技能补全、草稿等）
- 首页输入框功能更简单：纯文本输入 + 附件上传 + 发送

HomeInput 特性：
- 纯 textarea（或简化 Tiptap），支持 Enter 发送、Shift+Enter 换行
- 附件上传按钮（带"附件"文字标签）
- 规划模式切换按钮（本地状态，建会话后同步）
- 模型选择器（复用现有组件）
- 圆形发送按钮

### 5. 首页发送消息流程

```
用户在 HomeInput 输入 → onSend(text, attachments, mode)
  → const session = await sessionStore.createSession()
  → 提取首条消息前20字作为 intent，调用 updateSessionIntent(session.id, intent)
  → if (localMode === "planning") sessionStore.setMode(session.id, "planning")
  → navigate(`/chat/${session.id}`)
  → ChatRouteBridge 同步 store 后，AppShell 渲染
  → 通过 rewindDraft 或 appendDraftText 将消息内容带入 ChatInput
  → ChatInput 自动发送（或用户手动确认发送）
```

**简化方案**：首页发送后直接导航，消息通过 `setRewindDraft(sessionId, text)` 带入新会话的 ChatInput，让用户在聊天页看到消息已填充并自动发送。

### 6. HomeSidebar 会话历史

复用 `useSessionStore.sessions`（auth 恢复时已自动拉取，不重复 fetch）：
- 点击会话项 → `navigate(`/chat/${session.id}`)` （由 ChatRouteBridge 同步 store）
- 显示 `session.intent` 作为标题（截断显示），无 intent 则显示会话 ID 前 8 位
- "新对话" 按钮 → 直接回到 `/chat` 首页

### 7. 快捷场景卡片

点击卡片 → 将场景描述文本填入 HomeInput 的 textarea。

静态配置，不涉及 slash 命令注入（首页无会话态，无法解析 skillMention）：

```ts
const SCENARIOS = [
  { icon: "file-search", label: "合同审查", color: "#8B5CF6", prompt: "帮我审查以下合同，找出潜在的法律风险和不合理条款" },
  { icon: "chart-bar", label: "数据分析", color: "#3B82F6", prompt: "帮我分析以下数据，生成可视化报告和关键洞察" },
  { icon: "file-text", label: "报告撰写", color: "#22C55E", prompt: "帮我撰写一份专业报告" },
  { icon: "search", label: "信息检索", color: "#F97316", prompt: "帮我检索和整理以下主题的相关信息" },
  { icon: "plus", label: "更多场景", color: "#71717A", action: "navigate_to_skills" },
]
```

### 8. 时间感知问候语

纯前端，`new Date().getHours()` 判断时段。

## 测试策略

- TypeScript 类型检查通过（`pnpm typecheck`）
- Biome lint 通过（`pnpm lint`）
- 手动验证清单：
  1. `/` 重定向到 `/chat`
  2. `/chat` 显示首页（无 GlobalHeader）
  3. 首页发送消息 → 创建会话 → 跳转 `/chat/{id}`
  4. `/chat/{id}` 显示 AppShell（含 GlobalHeader）
  5. 刷新 `/chat/{id}` 后正确恢复会话
  6. 无效 sessionId 回退到 `/chat`
  7. 侧边栏历史点击切换会话
  8. 侧边栏导航项正确跳转
  9. 时间问候语随时段变化
  10. 快捷卡片点击填充输入框

## 安全考虑

无新增安全面。所有数据通过已有的 session API 获取，认证机制不变。
