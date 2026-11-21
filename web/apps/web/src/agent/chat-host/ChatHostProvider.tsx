import { canRevealRightTab } from "../lib/right-tab-registry"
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
import { useLocation } from "wouter"
import { useRenderModeStore } from "../../stores/render-mode-store"
import { useHideTodoPreference } from "../hooks/use-todo-preference"
import { buildToolUiPreviewTarget, isAppDevApplicationPreview } from "../lib/ui-meta"
import { MEMORIES_ROUTE } from "../routes"
import { findCachedSession, useSessionDetail } from "../runtime/session-cache"
import { composerChannels } from "@blade-hq/agent-react/internal"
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
    const isAppDev = findCachedSession(sessionId)?.solution_id === "app-dev"
    if (isAppDevApplicationPreview(card, isAppDev)) {
      useUiStore.getState().revealRightTab("vibe-preview")
      return
    }
    const target = buildToolUiPreviewTarget({ ...card, title }, toolCall.id, sessionId)
    if (target) useUiStore.getState().pushArtifact(target, "user")
  },
  openPlanPanel: () => {
    if (!canRevealRightTab("situation")) return
    const uiStore = useUiStore.getState()
    uiStore.setRightPanelCollapsed(false)
    uiStore.revealRightTab("situation")
  },
  appendToComposer: (sessionId, text, separate) => {
    composerChannels.addDraftAppend(sessionId, text, separate)
  },
  addComposerContext: (sessionId, context) => {
    composerChannels.addPendingContext(sessionId, context)
  },
}

export function ChatHostProvider({ client, children }: { client: BladeClient; children: ReactNode }) {
  const [, navigate] = useLocation()
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const includeBuiltinSkills = useRenderModeStore((state) => Boolean(state.showBuiltinSkills))
  const environment = useMemo<ChatEnvironment>(
    () => ({
      ...staticEnvironment, renderMode, includeBuiltinSkills,
      openBoardTask: (projectId, taskId) => navigate(`/p/${projectId}/tasks/${encodeURIComponent(taskId)}`),
    }),
    [renderMode, includeBuiltinSkills, navigate],
  )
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
