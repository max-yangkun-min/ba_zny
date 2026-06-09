import {
  buildMessageContent,
  apiFetch,
  getSocket,
  sessionsApi,
  type QuickScenario,
  uploadFiles,
  useAuthStore,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useEffect } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { useLocation } from "wouter"
import { HomeContent } from "../components/home/HomeContent"
import type { HomeAttachment } from "../components/home/HomeInput"
import { HomeSidebar } from "../components/home/HomeSidebar"
import { HeaderActions } from "../components/layout/HeaderActions"
import { useConfigStore } from "../stores/config-store"

interface InternalCreateSessionRequest {
  intent: string
  model: string | null
  is_persistent: boolean
}

interface CreateSessionResponse {
  session_id: string
}

function createBladeFrontendSession(request: InternalCreateSessionRequest) {
  return apiFetch<CreateSessionResponse>("/api/sessions", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const updateSessionIntent = useSessionStore((state) => state.updateSessionIntent)
  const setMode = useSessionStore((state) => state.setMode)
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const persistentDefault = useConfigStore((state) => state.persistentDefault)
  const [, navigate] = useLocation()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  const renderScenarioPrompt = (scenario: QuickScenario | null, userInput: string): string => {
    if (!scenario) return userInput
    const input = userInput.trim()
    const template = (scenario.prompt_template || "").trim()
    if (!template) return input
    if (template.includes("{user_input}")) {
      return template.replaceAll("{user_input}", input)
    }
    return `${template}\n${input}`.trim()
  }

  const writeSupportedSkillsFile = async (sessionId: string, scenario: QuickScenario) => {
    const payload = {
      scenario: {
        // id: scenario.id,
        name: scenario.name,
        // icon: scenario.icon,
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

  const handleSend = async (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    selectedScenario: QuickScenario | null,
    model: string | null,
    onUploadProgress?: (progress: number) => void,
  ) => {
    const rawIntent = text.trim() || "新会话"
    const intent = Array.from(rawIntent).slice(0, 20).join("")
    const mode = isPlanningMode ? "planning" : "executing"

    try {
      let sessionId: string
      let sessionPath: string

      if (isAppDevMode) {
        const result = await sessionsApi.createSessionWithRequest({
          intent,
          solution_id: "vibe-coding-v2",
          model,
        })
        sessionId = result.session_id
        sessionPath = `/sol/vibe-coding-v2/sess/${sessionId}`
        const now = new Date().toISOString()
        registerCreatedSession(
          {
            id: sessionId,
            intent,
            status: "created",
            created_at: now,
            updated_at: now,
            solution_id: "vibe-coding-v2",
          },
          mode,
        )
      } else {
        const result = await createBladeFrontendSession({
          intent,
          model,
          is_persistent: persistentDefault,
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
            is_persistent: persistentDefault,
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
      getSocket().send(sessionId, message, mode, undefined, { model: model || undefined })
    } catch (error) {
      console.error("[home] failed to create session", error)
      throw error
    }
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <PanelGroup direction="horizontal" className="h-full w-full">
        <Panel defaultSize={18} minSize={14} maxSize={34}>
          <HomeSidebar />
        </Panel>
        <PanelResizeHandle className="w-px cursor-col-resize bg-sidebar-border transition-colors hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel minSize={40}>
          <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-10">
        <div className="absolute right-6 top-6 z-10 flex max-w-[calc(100%-3rem)] items-center gap-3">
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            onLogout={logout}
          />
        </div>
        <HomeContent onSendMessage={handleSend} />
          </main>
        </Panel>
      </PanelGroup>
    </div>
  )
}
