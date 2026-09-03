import {
  apiFetch,
  buildMessageContent,
  getSocket,
  type QuickScenario,
  sessionsApi,
  uploadFiles,
  useSessionStore,
} from "@/agent"
import { invalidateChatProjectQueries } from "../../agent/stores/session-store"
import { useCallback } from "react"
import { useLocation } from "wouter"
import { GENERAL_CHAT_SOLUTION_ID } from "../session/session-list-utils"
import type { HomeAttachment } from "./HomeInput"

interface InternalCreateSessionRequest {
  intent: string
  model: string | null
  enable_thinking?: boolean
  solution_id: string
  chat_project_id?: string
}

interface CreateSessionResponse {
  session_id: string
}

interface CreateProjectResponse {
  initialization_session_id: string
}

export interface CreateSessionParams {
  text: string
  attachments: HomeAttachment[]
  isPlanningMode: boolean
  isAppDevMode: boolean
  selectedScenario: QuickScenario | null
  model: string | null
  thinkingEnabled: boolean | undefined
  reasoningLevel: string | undefined
  onUploadProgress?: (progress: number) => void
  /** 输入框里 @ 的知识库 id，随首条消息发给后端做预检索。 */
  kbIds?: number[]
  chatProjectId?: string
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
      reasoningLevel,
      onUploadProgress,
      kbIds,
      chatProjectId,
    }: CreateSessionParams) => {
      // Prepare the destination route while the session and attachments are being
      // created. Otherwise the first navigation loads a lazy route under the
      // app-wide Suspense boundary and briefly replaces the home screen.
      const destinationRouteReady = (
        isAppDevMode
          ? import("../../layouts/SolutionShell")
          : import("../layout/ChatRouteBridge")
      ).catch(() => undefined)
      const intent = ""
      const mode = isPlanningMode ? "planning" : "executing"

      try {
        let sessionId: string
        let sessionPath: string
        let bootstrapStarted = false

        if (isAppDevMode) {
          const finalText = renderScenarioPrompt(selectedScenario, text)
          const form = new FormData()
          form.set("description", "")
          form.set("original_requirement", finalText)
          form.set("initial_mode", mode)
          if (reasoningLevel) form.set("reasoning_level", reasoningLevel)
          form.set("model", model || "")
          if (thinkingEnabled !== undefined) form.set("enable_thinking", String(thinkingEnabled))
          for (const kbId of kbIds ?? []) form.append("knowledge_base_ids", String(kbId))
          for (const attachment of attachments) form.append("files", attachment.file, attachment.name)
          const response = await apiFetch<CreateProjectResponse>("/api/agent-board/projects", {
            method: "POST",
            body: form,
          })
          if (attachments.length > 0) onUploadProgress?.(100)
          sessionId = response.initialization_session_id
          bootstrapStarted = true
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
          chat_project_id: chatProjectId,
          })
          sessionId = result.session_id
          invalidateChatProjectQueries(chatProjectId)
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
              chat_project_id: chatProjectId,
              enable_thinking: thinkingEnabled,
            },
            mode,
          )
        }

        let uploadedFilePaths = new Map<string, string>()

        if (!bootstrapStarted && attachments.length > 0) {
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
        await destinationRouteReady
        navigate(sessionPath)
        if (bootstrapStarted) return
        getSocket().send(sessionId, message, mode, undefined, {
          model: model || undefined,
          thinkingOverride: thinkingEnabled,
          reasoningLevel,
          kbIds,
        })
      } catch (error) {
        console.error("[home] failed to create session", error)
        throw error
      }
    },
    [navigate, registerCreatedSession, setMode, updateSessionIntent],
  )
}
