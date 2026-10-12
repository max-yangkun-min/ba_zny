> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 移动端网页聊天适配 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

对应文档：[requirements.md](./requirements.md) · [design.md](./design.md)

**目标：** 让 Blade AI 的聊天首页与聊天详情页能在手机浏览器里正常使用，并打通手机通过局域网访问开发机的链路。

**架构：** 移动端与桌面端共用同一套路由和 URL，在 `HomePage` 与 `ChatRouteBridge` 两个页面组件内部按视口宽度（≤767px）分叉到移动端组件。壳层与输入框为移动端重写，消息渲染层复用桌面端组件。对现有代码只有三处侵入：给 `ChatView` 增加 `Composer` 定制槽位、抽取首页发送逻辑为共享 hook、`index.html` 增加 `viewport-fit=cover`。

**技术栈：** React 19 + TypeScript + Vite + Tailwind CSS 4 + wouter + Zustand + TanStack Query + radix-ui + Biome

## 全局约束

- 工作目录：所有前端命令在 `web/` 下执行；文件路径以仓库根 `blade-agent/` 为基准
- 分支：`feat/mobile-web-chat`（已创建，spec 已提交）
- 代码风格：Biome —— 行宽 100、双引号、**不写分号**
- 中文文案面向财务/法务/市场/产品等非技术用户，使用业务语言，禁止技术术语
- **禁止使用原生 `fetch` 调用后端 API**，必须走 `@/agent` 导出的 `apiFetch` / 各 `*Api` 模块
- **禁止滥用 `useEffect` / `useRef`**：派生状态用 `useMemo`，数据获取用 `useQuery`，状态管理用 Zustand
- **Zustand selector 禁止返回新对象/数组**：拆成多个原子 selector
- **禁止引入外部 CDN 资源**，也不新增第三方依赖（抽屉用已有的 `radix-ui`）
- 断点统一为 `max-width: 767px`，与 `UnifiedShell` 中已有的判断保持一致
- 视口高度统一写双声明 `h-[100vh] h-[100dvh]`（项目 browserslist 为 `Chrome >= 103`，`dvh` 需 108+）
- 提交信息：英文前缀 + 中文正文，如 `feat(ui): 新增移动端聊天壳层`；**禁止**写入 `Generated with Claude Code` 或 `Co-Authored-By: Claude`
- **本仓库 `apps/web` 没有测试框架**（vitest 只存在于 `packages/agent-client`、`packages/agent-react`），本计划不新建测试基建。每个任务的验证环节 = `pnpm typecheck` + `pnpm lint` + 明确的手动验证步骤

## 文件结构

**新建：**

| 路径 | 职责 |
|---|---|
| `web/apps/web/src/hooks/use-is-mobile.ts` | 视口是否为移动端的唯一判定入口 |
| `web/apps/web/src/components/home/use-create-session.ts` | 创建会话并发出首条消息的共享逻辑（桌面 + 移动端） |
| `web/apps/web/src/components/mobile/MobileShell.tsx` | 移动端外壳：顶栏 + 内容插槽 + 抽屉容器 |
| `web/apps/web/src/components/mobile/MobileSessionDrawer.tsx` | 左侧滑出的历史会话抽屉 |
| `web/apps/web/src/components/mobile/MobileComposer.tsx` | 移动端输入框（文本发送 + 停止） |
| `web/apps/web/src/components/mobile/MobileScenarioCards.tsx` | 快捷场景横向滚动卡片 |
| `web/apps/web/src/components/mobile/MobileHomePage.tsx` | 移动端聊天首页 |
| `web/apps/web/src/components/mobile/MobileChatPage.tsx` | 移动端聊天详情页 |

**修改：**

| 路径 | 改动 |
|---|---|
| `web/apps/web/vite.config.ts` | `server.host: true` |
| `dev.sh` | 后端 uvicorn 增加 `--host 0.0.0.0` |
| `docs/DEVELOPMENT.md` | 新增「在手机上访问开发环境」小节 |
| `web/apps/web/index.html` | viewport meta 增加 `viewport-fit=cover` |
| `web/apps/web/src/agent/components/chat/customization.ts` | 增加 `ComposerProps` 与 `Composer` 槽位 |
| `web/apps/web/src/agent/components/chat/ChatView.tsx` | 使用 `components?.Composer ?? ChatInput` |
| `web/apps/web/src/pages/HomePage.tsx` | 改用共享 hook；顶层按 `useIsMobile()` 分叉 |
| `web/apps/web/src/components/layout/ChatRouteBridge.tsx` | 顶层按 `useIsMobile()` 分叉 |

---

## 任务 1：打通手机局域网访问

**文件：**
- 修改：`web/apps/web/vite.config.ts`
- 修改：`dev.sh:100`
- 修改：`docs/DEVELOPMENT.md`

**接口：**
- 消费：无
- 产出：手机可通过 `http://<开发机IP>:5927` 访问开发环境（此时界面仍是桌面布局）

**背景：** 后端 CORS 已是 `allow_origins=["*"]`，vite 已配置 `allowedHosts: true` 且代理了 `/api`（含 ws 升级）与 `/socket.io`，因此手机访问的是**同源地址**，不存在跨域问题。唯一缺的是监听地址。

- [ ] **步骤 1：vite 监听所有网卡**

在 `web/apps/web/vite.config.ts` 的 `server` 配置块中，`port` 之前加一行：

```ts
  server: {
    host: true,
    port: 5927,
    strictPort: true,
    allowedHosts: true,
```

- [ ] **步骤 2：后端监听所有网卡**

`dev.sh` 第 100 行：

```bash
uv run uvicorn blade_agent.server.app:create_app --factory --host 0.0.0.0 --port 8020 &
```

- [ ] **步骤 3：补充开发文档**

在 `docs/DEVELOPMENT.md` 的 `## 验证` 小节之后、`## 常见问题` 之前，插入：

```markdown
## 在手机上访问开发环境

手机与开发机连同一 WiFi 即可访问，无需额外配置代理或证书：前端 dev server 已代理 `/api` 和 `/socket.io`，手机访问的是同源地址。

1. 正常启动后端和前端（`./dev.sh`）
2. 查开发机局域网 IPv4：macOS `ifconfig | grep "inet "`，Windows `ipconfig`
3. 手机浏览器打开 `http://<开发机IP>:5927`

常见故障：

| 现象 | 处理 |
|------|------|
| 手机打不开页面 | 防火墙未放行 5927。Windows 首次启动会弹窗，选「专用网络」；macOS 检查「系统设置 → 网络 → 防火墙」 |
| 同一 WiFi 仍连不上 | 公司 WiFi 常开启 AP 隔离（设备间互相不可见）。改用手机开热点、让开发机连上去，再用热点分配的 IP 访问 |
| 剪贴板、摄像头、语音输入不可用 | HTTP 不是安全上下文，浏览器禁用了这些 API。当前移动端功能不依赖它们；后续需要时再配置 HTTPS |

> 此方式仅用于本地开发调试，不作为部署方案。
```

- [ ] **步骤 4：验证**

```bash
cd web && pnpm dev
```

预期：终端输出中除 `Local: http://localhost:5927/` 外，还出现 `Network: http://192.168.x.x:5927/`。

用手机连同一 WiFi 打开该 Network 地址，预期：能加载登录页并成功登录，进入桌面版首页（此时布局仍是桌面版，属于预期）。

- [ ] **步骤 5：提交**

```bash
git add web/apps/web/vite.config.ts dev.sh docs/DEVELOPMENT.md
git commit -m "feat(build): dev server 监听局域网地址以支持手机访问"
```

_需求：1_

---

## 任务 2：铺设移动端基础设施

**文件：**
- 创建：`web/apps/web/src/hooks/use-is-mobile.ts`
- 修改：`web/apps/web/index.html`

**接口：**
- 消费：`web/apps/web/src/hooks/use-media-query.ts` 的 `useMediaQuery(query: string): boolean`
- 产出：`useIsMobile(): boolean` —— 供任务 7、8 的页面分叉使用

- [ ] **步骤 1：新建 useIsMobile**

创建 `web/apps/web/src/hooks/use-is-mobile.ts`：

```ts
import { useMediaQuery } from "./use-media-query"

/** 移动端断点：与 UnifiedShell 中已有的窄屏判断保持一致，避免出现第二套标准。 */
export const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)"

export function useIsMobile() {
  return useMediaQuery(MOBILE_BREAKPOINT_QUERY)
}
```

- [ ] **步骤 2：启用安全区**

`web/apps/web/index.html` 的 viewport meta 改为：

```html
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
```

注意：**不要**添加 `user-scalable=no` 或 `maximum-scale=1`，那会禁用无障碍缩放。

- [ ] **步骤 3：新建移动端组件目录**

```bash
mkdir -p web/apps/web/src/components/mobile
```

- [ ] **步骤 4：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：两条命令均通过，无新增报错。

- [ ] **步骤 5：提交**

```bash
git add web/apps/web/src/hooks/use-is-mobile.ts web/apps/web/index.html
git commit -m "feat(ui): 新增移动端断点 hook 与安全区视口配置"
```

_需求：2.1、2.2、5.4_

---

## 任务 3：抽取首页发送逻辑为共享 hook

**文件：**
- 创建：`web/apps/web/src/components/home/use-create-session.ts`
- 修改：`web/apps/web/src/pages/HomePage.tsx`

**接口：**
- 消费：`@/agent` 的 `apiFetch`、`buildMessageContent`、`getSocket`、`sessionsApi`、`uploadFiles`、`useSessionStore`、`QuickScenario` 类型；`../components/home/HomeInput` 的 `HomeAttachment` 类型
- 产出：
  ```ts
  interface CreateSessionParams {
    text: string
    attachments: HomeAttachment[]
    isPlanningMode: boolean
    isAppDevMode: boolean
    selectedScenario: QuickScenario | null
    model: string | null
    thinkingEnabled: boolean | undefined
    onUploadProgress?: (progress: number) => void
  }
  function useCreateSession(): (params: CreateSessionParams) => Promise<void>
  ```
  任务 7 的 `MobileHomePage` 依赖这个 hook

- [ ] **步骤 1：新建 use-create-session.ts**

创建 `web/apps/web/src/components/home/use-create-session.ts`，把 `HomePage.tsx` 中的逻辑原样搬过来（只把散参改为对象参数）：

```ts
import {
  apiFetch,
  buildMessageContent,
  getSocket,
  type QuickScenario,
  sessionsApi,
  uploadFiles,
  useSessionStore,
} from "@/agent"
import { useCallback } from "react"
import { useLocation } from "wouter"
import { GENERAL_CHAT_SOLUTION_ID } from "../session/session-list-utils"
import type { HomeAttachment } from "./HomeInput"

interface InternalCreateSessionRequest {
  intent: string
  model: string | null
  enable_thinking?: boolean
  solution_id: string
}

interface CreateSessionResponse {
  session_id: string
}

export interface CreateSessionParams {
  text: string
  attachments: HomeAttachment[]
  isPlanningMode: boolean
  isAppDevMode: boolean
  selectedScenario: QuickScenario | null
  model: string | null
  thinkingEnabled: boolean | undefined
  onUploadProgress?: (progress: number) => void
}

function createBladeFrontendSession(request: InternalCreateSessionRequest) {
  return apiFetch<CreateSessionResponse>("/api/sessions", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

function renderScenarioPrompt(scenario: QuickScenario | null, userInput: string): string {
  if (!scenario) return userInput
  const input = userInput.trim()
  const template = (scenario.prompt_template || "").trim()
  if (!template) return input
  if (template.includes("{user_input}")) {
    return template.replaceAll("{user_input}", input)
  }
  return `${template}\n${input}`.trim()
}

async function writeSupportedSkillsFile(sessionId: string, scenario: QuickScenario) {
  const payload = {
    scenario: {
      name: scenario.name,
    },
    skills: scenario.skills,
    preview_urls: scenario.preview_urls,
    init_script: scenario.init_script,
    generated_at: new Date().toISOString(),
  }
  await sessionsApi.writeFile(
    sessionId,
    ".agent/scenario/config.json",
    JSON.stringify(payload, null, 2),
  )
}

export function useCreateSession() {
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const updateSessionIntent = useSessionStore((state) => state.updateSessionIntent)
  const setMode = useSessionStore((state) => state.setMode)
  const [, navigate] = useLocation()

  return useCallback(
    async ({
      text,
      attachments,
      isPlanningMode,
      isAppDevMode,
      selectedScenario,
      model,
      thinkingEnabled,
      onUploadProgress,
    }: CreateSessionParams) => {
      const rawIntent = text.trim() || "新会话"
      const intent = Array.from(rawIntent).slice(0, 20).join("")
      const mode = isPlanningMode ? "planning" : "executing"

      try {
        let sessionId: string
        let sessionPath: string

        if (isAppDevMode) {
          const result = await sessionsApi.createSessionWithRequest({
            intent,
            solution_id: "app-dev",
            model,
            enable_thinking: thinkingEnabled,
          })
          sessionId = result.session_id
          sessionPath = `/sol/app-dev/sess/${sessionId}`
          const now = new Date().toISOString()
          registerCreatedSession(
            {
              id: sessionId,
              intent,
              status: "created",
              created_at: now,
              updated_at: now,
              solution_id: "app-dev",
              enable_thinking: thinkingEnabled,
            },
            mode,
          )
        } else {
          const result = await createBladeFrontendSession({
            intent,
            model,
            enable_thinking: thinkingEnabled,
            solution_id: GENERAL_CHAT_SOLUTION_ID,
          })
          sessionId = result.session_id
          sessionPath = `/chat/${sessionId}`
          const now = new Date().toISOString()
          registerCreatedSession(
            {
              id: sessionId,
              intent,
              status: "created",
              created_at: now,
              updated_at: now,
              is_persistent: true,
              solution_id: GENERAL_CHAT_SOLUTION_ID,
              enable_thinking: thinkingEnabled,
            },
            mode,
          )
        }

        let uploadedFilePaths = new Map<string, string>()

        if (attachments.length > 0) {
          const result = await uploadFiles(
            sessionId,
            ".",
            attachments.map((attachment) => attachment.file),
            {
              onProgress: (progress) => {
                if (typeof progress.percent === "number") {
                  onUploadProgress?.(progress.percent)
                }
              },
            },
          )
          const failedCounts = new Map<string, number>()
          for (const failedName of result.failed) {
            failedCounts.set(failedName, (failedCounts.get(failedName) ?? 0) + 1)
          }
          const uploadedQueue = [...result.uploaded]
          uploadedFilePaths = new Map(
            attachments.flatMap((attachment) => {
              const failedCount = failedCounts.get(attachment.name) ?? 0
              if (failedCount > 0) {
                failedCounts.set(attachment.name, failedCount - 1)
                return []
              }
              const uploadedPath = uploadedQueue.shift()
              return uploadedPath ? [[attachment.id, uploadedPath] as const] : []
            }),
          )
        }

        if (selectedScenario) {
          await writeSupportedSkillsFile(sessionId, selectedScenario)
        }

        const finalText = renderScenarioPrompt(selectedScenario, text)
        const message = buildMessageContent(
          finalText,
          attachments.map((attachment) => ({
            kind: "file" as const,
            name: attachment.name,
            mimeType: attachment.mimeType,
            uploadedPath: uploadedFilePaths.get(attachment.id),
          })),
        )
        updateSessionIntent(sessionId, intent)
        setMode(sessionId, mode)
        navigate(sessionPath)
        getSocket().send(sessionId, message, mode, undefined, {
          model: model || undefined,
          thinkingOverride: thinkingEnabled,
        })
      } catch (error) {
        console.error("[home] failed to create session", error)
        throw error
      }
    },
    [navigate, registerCreatedSession, setMode, updateSessionIntent],
  )
}
```

- [ ] **步骤 2：改写 HomePage.tsx**

`web/apps/web/src/pages/HomePage.tsx` 整体替换为：

```tsx
import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { HomeContent } from "../components/home/HomeContent"
import { useCreateSession } from "../components/home/use-create-session"
import { UnifiedShell } from "../components/layout/UnifiedShell"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  return (
    <UnifiedShell variant="home" showHeader={false}>
      <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-8">
        <HomeContent
          onSendMessage={(
            text,
            attachments,
            isPlanningMode,
            isAppDevMode,
            selectedScenario,
            model,
            thinkingEnabled,
            onUploadProgress,
          ) =>
            createSession({
              text,
              attachments,
              isPlanningMode,
              isAppDevMode,
              selectedScenario,
              model,
              thinkingEnabled,
              onUploadProgress,
            })
          }
        />
      </main>
    </UnifiedShell>
  )
}
```

- [ ] **步骤 3：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

启动 `./dev.sh`，在**桌面浏览器**打开 `http://localhost:5927`，执行：
1. 输入一段文字点发送 → 预期跳转到 `/chat/<id>` 并收到回复
2. 回到首页，点一个快捷场景卡片再发送 → 预期会话正常创建、场景提示词生效
3. 回到首页，带一个附件发送 → 预期附件上传成功且出现在消息里

- [ ] **步骤 4：提交**

```bash
git add web/apps/web/src/components/home/use-create-session.ts web/apps/web/src/pages/HomePage.tsx
git commit -m "refactor(ui): 抽取首页创建会话逻辑为共享 hook"
```

_需求：6.4_

---

## 任务 4：为 ChatView 增加 Composer 定制槽位

**文件：**
- 修改：`web/apps/web/src/agent/components/chat/customization.ts`
- 修改：`web/apps/web/src/agent/components/chat/ChatView.tsx:110-140`

**接口：**
- 消费：现有 `ChatViewComponents`、`ChatInput`
- 产出：
  ```ts
  export type ComposerProps = ComponentProps<typeof ChatInput>
  // ChatViewComponents 新增 Composer?: ComponentType<ComposerProps>
  ```
  任务 6 的 `MobileComposer` 实现这个 props 类型，任务 8 通过 `components={{ Composer: MobileComposer }}` 注入

**背景：** `ChatView` 现在硬编码渲染 `ChatInput`。`customization.ts` 已有 `classNames / components / renderers` 三类定制点，本任务只是把漏掉的输入框补进去。不传 `Composer` 时行为与现在完全一致。

`ComposerProps` 直接取 `ComponentProps<typeof ChatInput>` 而不是手写字段清单，可以保证 `ChatInput` 始终能赋给这个槽位，也不会随 `ChatInput` 演进而漂移。`customization.ts` 与 `ChatInput.tsx` 之间的循环引用是**纯类型引用**（`import type`），编译后擦除，不产生运行时循环。

- [ ] **步骤 1：在 customization.ts 中定义 ComposerProps**

`web/apps/web/src/agent/components/chat/customization.ts` 顶部 import 区改为：

```ts
import { createElement, type ComponentProps, type ComponentType, type ReactNode } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import type { ContentBlock } from "../../schemas/projection"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import type { ChatInput } from "./ChatInput"
import type { ErrorChatMessage, UserChatMessage } from "./UserMessageBubble"
```

在 `ChatViewComponents` 之前新增类型：

```ts
/**
 * 输入框（Composer）的 props 契约。
 * 直接取自 ChatInput，保证默认实现始终可赋值，且不随 ChatInput 演进而漂移。
 * 自定义实现只需取用其中关心的字段，其余忽略即可。
 */
export type ComposerProps = ComponentProps<typeof ChatInput>
```

在 `ChatViewComponents` 中增加槽位：

```ts
export interface ChatViewComponents {
  EmptyState?: ComponentType
  UserMessage?: ComponentType<{ message: UserChatMessage; className?: string }>
  ErrorMessage?: ComponentType<{ message: ErrorChatMessage; className?: string }>
  AssistantTurn?: ComponentType<AssistantTurnComponentProps>
  ToolCall?: ComponentType<ToolCallComponentProps>
  SkillStatusBar?: ComponentType<SkillStatusBarComponentProps>
  /** 自定义输入框；不传时使用默认的 ChatInput。 */
  Composer?: ComponentType<ComposerProps>
}
```

- [ ] **步骤 2：ChatView 使用槽位**

`web/apps/web/src/agent/components/chat/ChatView.tsx` 中，在 `const SkillStatus = components?.SkillStatusBar` 那一行下面加：

```tsx
  const Composer = components?.Composer ?? ChatInput
```

然后把 JSX 里的 `<ChatInput` 改成 `<Composer`，对应的闭合标签 `/>` 保持不变（该元素是自闭合的，只需改开标签的标签名）。其余 props 一个都不动。

- [ ] **步骤 3：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。若 `pnpm typecheck` 报 `ChatInput` 循环引用错误，确认第 1 步用的是 `import type` 而非 `import`。

桌面浏览器打开任一会话 `/chat/<id>`，逐项确认输入框功能未受影响：
1. 输入文字并发送
2. 输入 `/` 弹出命令菜单
3. 输入 `@` 弹出文件补全
4. 生成中点击停止按钮

- [ ] **步骤 4：提交**

```bash
git add web/apps/web/src/agent/components/chat/customization.ts web/apps/web/src/agent/components/chat/ChatView.tsx
git commit -m "feat(chat): ChatView 支持自定义输入框组件"
```

_需求：6.2_

---

## 任务 5：实现移动端外壳与会话抽屉

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileShell.tsx`
- 创建：`web/apps/web/src/components/mobile/MobileSessionDrawer.tsx`

**接口：**
- 消费：任务 2 的 `useIsMobile` 不在此使用；使用 `@/agent` 的 `sessionsApi`、`useAuthStore`；`../session/session-list-utils` 的 `filterSessionsForList`、`getSessionRoute`、`groupSessionsByTime`
- 产出：
  ```tsx
  interface MobileShellProps {
    title?: ReactNode
    actions?: ReactNode
    children: ReactNode
  }
  export function MobileShell(props: MobileShellProps): JSX.Element
  ```
  任务 7、8 的页面用它包裹内容

**说明：** 抽屉基于已有依赖 `radix-ui` 的 `Dialog` 实现（复用其焦点管理与 Esc 关闭），**不实现边缘滑动手势** —— iOS Safari 左缘是系统返回手势区，自定义滑动会与之冲突。

- [ ] **步骤 1：实现 MobileSessionDrawer**

创建 `web/apps/web/src/components/mobile/MobileSessionDrawer.tsx`：

```tsx
import { sessionsApi, useAuthStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { MessageSquarePlus, X } from "lucide-react"
import { useMemo } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { useLocation } from "wouter"
import {
  filterSessionsForList,
  getSessionRoute,
  groupSessionsByTime,
} from "../session/session-list-utils"

const DRAWER_SESSION_LIMIT = 30

interface MobileSessionDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function MobileSessionDrawer({ open, onOpenChange }: MobileSessionDrawerProps) {
  const user = useAuthStore((state) => state.user)
  const [, navigate] = useLocation()

  const { data, isPending } = useQuery({
    queryKey: ["sessions", "mobile-drawer", user?.id ?? "anonymous"],
    queryFn: () =>
      sessionsApi.listSessionsPaginated({
        limit: DRAWER_SESSION_LIMIT,
        offset: 0,
        template_id_prefix: "default",
      }),
    enabled: Boolean(user) && open,
  })

  const groups = useMemo(() => {
    const items = data?.items ?? []
    return groupSessionsByTime(filterSessionsForList(items, null), { includePinned: true })
  }, [data?.items])

  const go = (path: string) => {
    onOpenChange(false)
    navigate(path)
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in data-[state=closed]:fade-out" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 left-0 z-50 flex w-[84vw] max-w-[320px] flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-xl duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-left data-[state=closed]:slide-out-to-left"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DialogPrimitive.Title className="sr-only">历史对话</DialogPrimitive.Title>
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
            <span className="text-sm font-medium text-[hsl(var(--foreground))]">历史对话</span>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
            >
              <X size={18} />
            </DialogPrimitive.Close>
          </div>

          <button
            type="button"
            onClick={() => go("/")}
            className="mx-3 mt-3 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-sm font-medium text-[hsl(var(--foreground))]"
          >
            <MessageSquarePlus size={16} />
            新建对话
          </button>

          <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            {isPending && (
              <p className="px-1 py-4 text-xs text-[hsl(var(--muted-foreground))]">加载中…</p>
            )}
            {!isPending && groups.length === 0 && (
              <p className="px-1 py-4 text-xs text-[hsl(var(--muted-foreground))]">
                还没有对话记录
              </p>
            )}
            {groups.map((group) => (
              <section key={group.key} className="mb-4">
                <h2 className="px-1 pb-1 text-xs text-[hsl(var(--muted-foreground))]">
                  {group.label}
                </h2>
                {group.sessions.map((session) => (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => go(getSessionRoute(session))}
                    className="flex min-h-11 w-full items-center rounded-lg px-2 text-left text-sm text-[hsl(var(--foreground))] active:bg-[hsl(var(--accent))]"
                  >
                    <span className="truncate">{session.intent?.trim() || "新会话"}</span>
                  </button>
                ))}
              </section>
            ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
```

- [ ] **步骤 2：实现 MobileShell**

创建 `web/apps/web/src/components/mobile/MobileShell.tsx`：

```tsx
import { Menu } from "lucide-react"
import { type ReactNode, useState } from "react"
import { MobileSessionDrawer } from "./MobileSessionDrawer"

interface MobileShellProps {
  title?: ReactNode
  actions?: ReactNode
  children: ReactNode
}

export function MobileShell({ title, actions, children }: MobileShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false)

  return (
    // 双声明：不支持 dvh 的浏览器（Chrome < 108）回落到 vh。
    <div className="flex h-[100vh] h-[100dvh] flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header
        className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] px-1"
        style={{ paddingTop: "env(safe-area-inset-top)" }}
      >
        <button
          type="button"
          aria-label="打开历史对话"
          onClick={() => setDrawerOpen(true)}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
        >
          <Menu size={20} />
        </button>
        <div className="min-w-0 flex-1 truncate text-center text-sm font-medium">{title}</div>
        <div className="flex h-11 min-w-11 shrink-0 items-center justify-end">{actions}</div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>

      <MobileSessionDrawer open={drawerOpen} onOpenChange={setDrawerOpen} />
    </div>
  )
}
```

- [ ] **步骤 3：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

此时组件还没被任何路由使用，界面上看不到效果 —— 属于预期，任务 7 接入。

若 `groupSessionsByTime` 的第二参数签名与此处不符，以 `web/apps/web/src/components/session/session-list-utils.ts` 中的实际定义为准调整调用。

- [ ] **步骤 4：提交**

```bash
git add web/apps/web/src/components/mobile/
git commit -m "feat(ui): 新增移动端外壳与历史对话抽屉"
```

_需求：3.5、3.6、3.7、5.1、5.4、5.5、5.8_

---

## 任务 6：实现移动端输入框

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileComposer.tsx`

**接口：**
- 消费：任务 4 的 `ComposerProps`
- 产出：`export function MobileComposer(props: ComposerProps): JSX.Element` —— 任务 7、8 都要用

**要点：**
- `text-base`（16px）起步，否则 iOS 聚焦时会自动放大整个页面
- 位于 flex column 底部，**不用 `position: fixed`**（iOS 键盘弹出时 fixed 定位会失效）
- 底部 `env(safe-area-inset-bottom)` 避开小白条
- 按钮 44×44 起
- 只取用 `onSend` / `onStop` / `isStreaming` / `isStopping`，其余 `ComposerProps` 字段忽略

- [ ] **步骤 1：实现 MobileComposer**

创建 `web/apps/web/src/components/mobile/MobileComposer.tsx`：

```tsx
import type { ComposerProps } from "@/agent/components/chat/customization"
import { ArrowUp, Square } from "lucide-react"
import { useState } from "react"

const MAX_TEXTAREA_HEIGHT = 140

export function MobileComposer({ onSend, onStop, isStreaming, isStopping }: ComposerProps) {
  const [text, setText] = useState("")
  const canSend = text.trim().length > 0

  const handleSend = () => {
    const content = text.trim()
    if (!content) return
    onSend(content)
    setText("")
  }

  return (
    <div
      className="shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 pt-2"
      style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)" }}
    >
      <div className="flex items-end gap-2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2">
        <textarea
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            const element = event.target
            element.style.height = "auto"
            element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
          }}
          rows={1}
          aria-label="输入消息"
          placeholder="告诉 Blade AI 你想完成什么…"
          // text-base = 16px：低于 16px 时 iOS 聚焦会自动放大页面
          className="max-h-[140px] min-h-11 flex-1 resize-none bg-transparent px-1 py-2 text-base leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
        />
        {isStreaming ? (
          <button
            type="button"
            aria-label="停止生成"
            disabled={isStopping}
            onClick={() => onStop()}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[hsl(var(--secondary))] text-[hsl(var(--secondary-foreground))] disabled:opacity-50"
          >
            <Square size={16} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="发送"
            disabled={!canSend}
            onClick={handleSend}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] disabled:opacity-40"
          >
            <ArrowUp size={18} />
          </button>
        )}
      </div>
    </div>
  )
}
```

- [ ] **步骤 2：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。若 `onSend(content)` 报类型错误，检查 `ChatInput` 的 `onSend` 第一参数类型 `MessageContent` 是否接受纯字符串（`buildMessageContent` 在无附件时返回字符串，说明接受）。

- [ ] **步骤 3：提交**

```bash
git add web/apps/web/src/components/mobile/MobileComposer.tsx
git commit -m "feat(ui): 新增移动端输入框"
```

_需求：4.3、5.2、5.3、5.4、5.5_

---

## 任务 7：实现移动端聊天首页

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileScenarioCards.tsx`
- 创建：`web/apps/web/src/components/mobile/MobileHomePage.tsx`
- 修改：`web/apps/web/src/pages/HomePage.tsx`

**接口：**
- 消费：任务 3 的 `useCreateSession`、任务 5 的 `MobileShell`、任务 6 的 `MobileComposer`、任务 2 的 `useIsMobile`
- 产出：手机访问 `/` 得到移动端首页

**说明：** 快捷场景数据不抽 hook —— `QuickScenarioCards` 用的是 TanStack Query，移动端以**相同的 queryKey `["quick-scenarios"]`** 再调一次即可，缓存自动共享。

- [ ] **步骤 1：实现 MobileScenarioCards**

创建 `web/apps/web/src/components/mobile/MobileScenarioCards.tsx`：

```tsx
import { type QuickScenario, scenariosApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"

interface MobileScenarioCardsProps {
  selectedScenarioId: number | null
  onSelect: (scenario: QuickScenario | null) => void
}

export function MobileScenarioCards({
  selectedScenarioId,
  onSelect,
}: MobileScenarioCardsProps) {
  // 与 QuickScenarioCards 使用同一 queryKey，缓存由 TanStack Query 共享。
  const { data: scenarios = [] } = useQuery({
    queryKey: ["quick-scenarios"],
    queryFn: () => scenariosApi.listQuickScenarios(),
  })

  if (scenarios.length === 0) return null

  return (
    <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
      {scenarios.map((scenario) => {
        const selected = scenario.id === selectedScenarioId
        return (
          <button
            key={scenario.id}
            type="button"
            onClick={() => onSelect(selected ? null : scenario)}
            className={`min-h-11 shrink-0 whitespace-nowrap rounded-full border px-4 text-sm ${
              selected
                ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))]"
                : "border-[hsl(var(--border))] text-[hsl(var(--foreground))]"
            }`}
          >
            {scenario.name}
          </button>
        )
      })}
    </div>
  )
}
```

- [ ] **步骤 2：实现 MobileHomePage**

创建 `web/apps/web/src/components/mobile/MobileHomePage.tsx`：

```tsx
import { type QuickScenario, useSessionStore } from "@/agent"
import type { ComposerProps } from "@/agent/components/chat/customization"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { GreetingHeader } from "../home/GreetingHeader"
import { useCreateSession } from "../home/use-create-session"
import { MobileComposer } from "./MobileComposer"
import { MobileScenarioCards } from "./MobileScenarioCards"
import { MobileShell } from "./MobileShell"

export function MobileHomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const [selectedScenario, setSelectedScenario] = useState<QuickScenario | null>(null)
  const [isSending, setIsSending] = useState(false)

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  const handleSend: ComposerProps["onSend"] = (content) => {
    if (isSending) return
    setIsSending(true)
    void createSession({
      text: typeof content === "string" ? content : "",
      attachments: [],
      isPlanningMode: false,
      isAppDevMode: false,
      selectedScenario,
      model: null,
      thinkingEnabled: undefined,
    })
      .catch(() => {
        toast.error("创建对话失败，请重试")
      })
      .finally(() => {
        setIsSending(false)
      })
  }

  return (
    <MobileShell title="Blade AI">
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto px-4 pb-4">
        <div className="flex flex-col gap-5 pt-10">
          <GreetingHeader />
          <MobileScenarioCards
            selectedScenarioId={selectedScenario?.id ?? null}
            onSelect={setSelectedScenario}
          />
        </div>
      </div>
      <MobileComposer
        onSend={handleSend}
        onStop={() => {}}
        isStreaming={false}
        isStopping={false}
      />
    </MobileShell>
  )
}
```

注意：`GreetingHeader` 的标题是 `text-[30px]`，在 320px 宽屏上可能偏大。若手机实测溢出，在包裹层加 `[&_h1]:text-[22px]` 覆盖，不要改 `GreetingHeader` 本身（桌面端在用）。

- [ ] **步骤 3：HomePage 顶层分叉**

在 `web/apps/web/src/pages/HomePage.tsx` 中加入分叉。import 区增加：

```tsx
import { MobileHomePage } from "../components/mobile/MobileHomePage"
import { useIsMobile } from "../hooks/use-is-mobile"
```

在 `HomePage` 函数体最前面（所有 hook 调用**之后**、return 之前）加：

```tsx
  const isMobile = useIsMobile()

  if (isMobile) {
    return <MobileHomePage />
  }
```

**注意 hook 顺序**：`useIsMobile()`、`useSessionStore(...)`、`useCreateSession()`、`useEffect(...)` 都必须在 `if (isMobile)` 之前调用完，否则违反 React hooks 规则。

- [ ] **步骤 4：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

桌面浏览器打开 `http://localhost:5927`：
1. 正常宽度下 → 桌面版首页，与改动前一致
2. 打开 DevTools 设备模拟切到 iPhone 14（390px）→ 切换为移动端首页
3. 输入文字点发送 → 跳转 `/chat/<id>`（详情页此时还是桌面布局，任务 8 处理）
4. 点汉堡 → 抽屉打开显示历史对话；点一条 → 抽屉关闭并跳转
5. 把宽度依次调到 320px / 767px / 768px → 767px 及以下是移动端，768px 是桌面版，且无横向滚动条

- [ ] **步骤 5：提交**

```bash
git add web/apps/web/src/components/mobile/ web/apps/web/src/pages/HomePage.tsx
git commit -m "feat(ui): 新增移动端聊天首页"
```

_需求：2.1、3.1、3.2、3.3、3.4_

---

## 任务 8：实现移动端聊天详情页

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileChatPage.tsx`
- 修改：`web/apps/web/src/components/layout/ChatRouteBridge.tsx:186`（`return renderShell ? renderShell() : <AppShell />` 那一行）

**接口：**
- 消费：任务 4 的 `Composer` 槽位、任务 5 的 `MobileShell`、任务 6 的 `MobileComposer`、任务 2 的 `useIsMobile`
- 产出：手机访问 `/chat/:sessionId` 得到移动端详情页

**说明：**
- 工具调用 / 思考过程**沿用 `ToolCallBlock` 现有折叠行为**（流式中自动展开、结束后折叠），本任务不改其默认值
- 只读会话的输入框隐藏由 `ChatView` 既有的 `isViewer` 分支处理，无需额外代码
- `ChatRouteBridge` 已有 `renderShell` 参数供 solution 路由传入自定义壳层，本任务只改它的**默认分支**，不影响传了 `renderShell` 的调用方

- [ ] **步骤 1：实现 MobileChatPage**

创建 `web/apps/web/src/components/mobile/MobileChatPage.tsx`：

```tsx
import { useSessionStore } from "@/agent"
import { ChatView } from "@/agent/components/chat"
import { MobileComposer } from "./MobileComposer"
import { MobileShell } from "./MobileShell"

export function MobileChatPage() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const title = useSessionStore(
    (state) => state.sessions.find((session) => session.id === state.activeSessionId)?.intent,
  )

  if (!activeSessionId) {
    return (
      <MobileShell title="Blade AI">
        <div className="grid flex-1 place-items-center text-sm text-[hsl(var(--muted-foreground))]">
          暂无活跃会话
        </div>
      </MobileShell>
    )
  }

  return (
    <MobileShell title={title?.trim() || "新会话"}>
      <ChatView
        sessionId={activeSessionId}
        components={{ Composer: MobileComposer }}
        classNames={{
          root: "flex-1",
          messageListContent: "px-3",
        }}
      />
    </MobileShell>
  )
}
```

关于消息操作：`MessageActions`（复制按钮）是常驻元素而非悬停显隐，移动端**保留**；它的 `copyToClipboard` 已内置 `document.execCommand` 回退，HTTP 非安全上下文下也能用。`UserMessageBubble`、`TurnNavRail` 等组件里确实存在 `group-hover` 显隐的元素，但第一版不预先处理 —— 留到任务 9 真机验收，发现不可达或占位时再逐个收敛。

- [ ] **步骤 2：ChatRouteBridge 分叉**

`web/apps/web/src/components/layout/ChatRouteBridge.tsx` import 区增加：

```tsx
import { MobileChatPage } from "../mobile/MobileChatPage"
import { useIsMobile } from "@/hooks/use-is-mobile"
```

在组件顶部（与其它 hook 调用放在一起，**在所有 `useEffect` 之前或之后均可，但必须在任何提前 return 之前**）加：

```tsx
  const isMobile = useIsMobile()
```

把文件末尾的

```tsx
  return renderShell ? renderShell() : <AppShell />
```

改为

```tsx
  if (renderShell) return renderShell()
  return isMobile ? <MobileChatPage /> : <AppShell />
```

- [ ] **步骤 3：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

桌面浏览器 DevTools 设备模拟（iPhone 14）下走完整链路：
1. 首页输入 → 发送 → 跳转详情页 → 历史消息渲染 → 流式逐字输出 → 自动滚到底
2. 生成过程中点停止 → 输出中断
3. 工具调用块：生成中自动展开，结束后折叠，点标题行可展开
4. 长按消息文本 → 可选中复制；点消息下方「复制」按钮 → 提示「已复制」
5. 汉堡 → 抽屉 → 切另一个会话 → 消息正确切换
6. 切回桌面宽度 → 恢复桌面三栏布局，会话不丢

- [ ] **步骤 4：提交**

```bash
git add web/apps/web/src/components/mobile/MobileChatPage.tsx web/apps/web/src/components/layout/ChatRouteBridge.tsx
git commit -m "feat(ui): 新增移动端聊天详情页"
```

_需求：2.2、4.1、4.2、4.4、4.5、4.6、4.7、5.6_

---

## 任务 9：真机验收与收尾

**文件：**
- 可能修改：`web/apps/web/src/hooks/use-media-query.ts`（仅在出现首帧闪烁时）

**接口：**
- 消费：任务 1-8 的全部产出
- 产出：可交付的移动端第一版

- [ ] **步骤 1：全量静态检查**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过，零报错。

- [ ] **步骤 2：桌面端回归**

桌面浏览器（宽度 > 768px）确认与改造前一致：
1. 首页：输入发送、快捷场景卡片、附件上传、App Dev 模式入口
2. 详情页：`/` 命令菜单、`@` 文件补全、模型选择、规划模式、停止按钮
3. 侧栏折叠/展开、可拖拽分栏
4. Solution 会话（`/sol/<id>/sess/<sid>`）仍走各自的 `renderShell`，未被移动端分支影响

- [ ] **步骤 3：真机验收**

手机连同一 WiFi 打开 `http://<开发机IP>:5927`，逐项确认：

| # | 验收项 | 预期 |
|---|---|---|
| 1 | 首页布局 | 无横向滚动，问候语不溢出 |
| 2 | 聚焦输入框 | 页面**不放大**，键盘**不遮挡**输入框 |
| 3 | 发送消息 | 建会话 → 跳转 → 流式输出 → 自动滚底 |
| 4 | 工具调用块 | 生成中展开，结束后折叠，可手动展开 |
| 5 | 停止按钮 | 生成中断 |
| 6 | 抽屉 | 开合正常，切会话后消息正确加载 |
| 7 | 锁屏解锁 / 切后台再回前台 | WebSocket 重连，连接提示条行为正常 |
| 8 | 横竖屏切换 | 不破版 |
| 9 | 滚动 | 地址栏伸缩时页面高度不跳动（Chrome 108+ / Safari 15.4+）|
| 10 | 消息复制按钮 | HTTP 下也能复制成功（走 `execCommand` 回退）|
| 11 | `group-hover` 显隐元素 | 检查 `UserMessageBubble`、`TurnNavRail` 在触屏下是否不可达或占位；如有问题在此收敛 |

- [ ] **步骤 4：按实测结果修复（仅在需要时执行）**

- **首帧闪现桌面布局**：`useMediaQuery` 的 `useState` 初值是 `false`，导致首帧总是渲染桌面版。改 `web/apps/web/src/hooks/use-media-query.ts`：

  ```ts
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  )
  ```

  这是全局 hook，改完需回归确认 `UnifiedShell` 的窄屏行为未受影响。

- **问候语在 320px 溢出**：在 `MobileHomePage` 包裹 `GreetingHeader` 的容器上加 `[&_h1]:text-[22px]`。

- **键盘仍遮挡输入框**：再引入 `visualViewport` 监听做补偿；此前不要预先加。

- [ ] **步骤 5：提交并推送**

```bash
git add -A
git commit -m "fix(ui): 移动端真机验收问题修复"
git push -u origin feat/mobile-web-chat
```

若步骤 4 无改动则跳过 commit，直接 push。**push 前需用户确认。**

_需求：5.7、6.1、6.3_
