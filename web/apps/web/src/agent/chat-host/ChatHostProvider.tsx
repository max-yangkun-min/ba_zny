/**
 * 内置 Web 给 agent-react 聊天组件的基础注入：客户端与宿主动作（BladeProvider）、会话来源（登记表）、
 * 聊天环境里不带重依赖的部分（渲染模式、会话详情、提示、各类面板动作）。挂在应用根部。
 *
 * 虚拟列表、代码高亮、mermaid、富输入、开发者视图这些重依赖在 `ChatRuntimeEnvironment`
 * （chat-environment.tsx）里，由聊天页的 chunk 引入，不进首屏。
 */
import type { BladeClient } from "@blade-hq/agent-client"
import {
  BladeProvider,
  type ChatEnvironment,
  ChatEnvironmentProvider,
  RichInputServicesProvider,
  SessionSourceProvider,
} from "@blade-hq/agent-react/internal"
import { type ReactNode, useMemo } from "react"
import { toast } from "sonner"
import { useRenderModeStore } from "../../stores/render-mode-store"
import { useHideTodoPreference } from "../hooks/use-todo-preference"
import { buildToolUiPreviewTarget, isAppDevApplicationPreview } from "../lib/ui-meta"
import { MEMORIES_ROUTE } from "../routes"
import { findCachedSession, useSessionDetail } from "../runtime/session-cache"
import { useUiBridgeStore } from "../stores/ui-bridge-store"
import { useUiStore } from "../stores/ui-store"
import { builtinHost } from "./host"
import { useBuiltinInputServices } from "./input-services"
import { registrySessionSource } from "./session-source"

function useHideTodo(): boolean {
  return useHideTodoPreference().data ?? false
}

const staticEnvironment: Omit<ChatEnvironment, "renderMode"> = {
  useSessionDetail,
  useHideTodo,
  memoriesHref: MEMORIES_ROUTE,
  notify: (kind, message, options) => {
    const toastOptions = { description: options?.description, duration: options?.duration }
    if (kind === "success") toast.success(message, toastOptions)
    else if (kind === "info") toast.info(message, toastOptions)
    else toast.error(message, toastOptions)
  },
  openToolPreview: ({ sessionId, toolCall, card, title }) => {
    // 只读缓存、不发请求：会话的 solution_id 不会变，进入会话时 bootstrap 已先取好详情
    const isAppDev = findCachedSession(sessionId)?.solution_id === "app-dev"
    if (isAppDevApplicationPreview(card, isAppDev)) {
      useUiStore.getState().setActiveRightTab("vibe-preview")
      return
    }
    const target = buildToolUiPreviewTarget({ ...card, title }, toolCall.id, sessionId)
    if (target) useUiStore.getState().pushArtifact(target, "user")
  },
  openPlanPanel: () => {
    const uiStore = useUiStore.getState()
    uiStore.setRightPanelCollapsed(false)
    uiStore.setActiveRightTab("situation")
  },
  appendToComposer: (sessionId, text, separate) => {
    useUiBridgeStore.getState().addDraftAppend(sessionId, text, separate)
  },
  addComposerContext: (sessionId, context) => {
    useUiBridgeStore.getState().addPendingContext(sessionId, context)
  },
}

export function ChatHostProvider({ client, children }: { client: BladeClient; children: ReactNode }) {
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const environment = useMemo<ChatEnvironment>(() => ({ ...staticEnvironment, renderMode }), [renderMode])
  const inputServices = useBuiltinInputServices()
  return (
    <BladeProvider client={client} host={builtinHost}>
      <SessionSourceProvider source={registrySessionSource}>
        <ChatEnvironmentProvider value={environment}>
          <RichInputServicesProvider value={inputServices}>{children}</RichInputServicesProvider>
        </ChatEnvironmentProvider>
      </SessionSourceProvider>
    </BladeProvider>
  )
}
