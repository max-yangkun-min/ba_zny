import type { TopicAssetRef } from "@blade-hq/agent-client"
import {
  apiFetch,
  sessionsApi,
  buildMessageContent,
  invalidateChatGroupQueries,
  patchSessionCaches,
  registerCreatedSession,
  sendSessionMessage,
  uploadFiles,
  useSessionStore,
} from "@/agent"
import { uploadedPathsById } from "@blade-hq/agent-react/rich-input"
import { useAuthStore } from "../../agent/stores/auth-store"
import { useCallback, useRef } from "react"
import { useLocation } from "wouter"
import { GENERAL_CHAT_SOLUTION_ID } from "../session/session-list-utils"
import type { HomeAttachment } from "./HomeInput"
import { usePendingConnectorsStore } from "./pending-connectors"

interface InternalCreateSessionRequest {
  intent: string
  model: string | null
  enable_thinking?: boolean
  solution_id: string
  chat_group_id?: string
}

interface CreateProjectResponse {
  initialization_session_id: string
}

const DEFAULT_PLUGINS_WAIT_MS = 3000

export interface CreateSessionParams {
  text: string
  attachments: HomeAttachment[]
  isPlanningMode: boolean
  isAppDevMode: boolean
  model: string | null
  thinkingEnabled: boolean | undefined
  reasoningLevel: string | undefined
  onUploadProgress?: (progress: number) => void
  refs?: import("@blade-hq/agent-client").MessageRef[]
  topicAssetRefs?: TopicAssetRef[]
  chatGroupId?: string
}

export type CreateSessionOutcome =
  | { status: "sent"; sessionId: string }
  | { status: "deferred"; sessionId: string }
  | { status: "discarded" }

interface CreateIdentity {
  userId: string
  epoch: number
}

class CreateIdentityChanged extends Error {}

function captureCreateIdentity(): CreateIdentity | null {
  const { user, token, socketAuthToken, authEpoch, loggingOut } = useAuthStore.getState()
  return user && (token || socketAuthToken) && !loggingOut
    ? { userId: user.id, epoch: authEpoch }
    : null
}

function isCurrentCreateIdentity(identity: CreateIdentity): boolean {
  const { user, token, socketAuthToken, authEpoch, loggingOut } = useAuthStore.getState()
  return !loggingOut && Boolean(token || socketAuthToken) && user?.id === identity.userId && authEpoch === identity.epoch
}

function ensureCreateIdentity(identity: CreateIdentity): void {
  if (!isCurrentCreateIdentity(identity)) throw new CreateIdentityChanged()
}

interface StagedSend {
  key: string
  sessionId: string
  sessionPath: string
  uploadedFilePaths: Map<string, string>
  identity: CreateIdentity
}

function draftKey(text: string, attachments: HomeAttachment[]): string {
  return `${text}\u0000${attachments.map((attachment) => attachment.id).join(",")}`
}

function createBladeFrontendSession(request: InternalCreateSessionRequest) {
  return sessionsApi.createSessionWithRequest(request)
}

export async function createSessionInGroup(groupId: string): Promise<string | null> {
  const identity = captureCreateIdentity()
  if (!identity) return null
  const { session_id: sessionId } = await createBladeFrontendSession({
    intent: "",
    model: null,
    solution_id: GENERAL_CHAT_SOLUTION_ID,
    chat_group_id: groupId,
  })
  if (!isCurrentCreateIdentity(identity)) return null
  const now = new Date().toISOString()
  registerCreatedSession({
    id: sessionId,
    intent: "",
    status: "created",
    created_at: now,
    updated_at: now,
    is_persistent: true,
    solution_id: GENERAL_CHAT_SOLUTION_ID,
    chat_group_id: groupId,
  })
  invalidateChatGroupQueries(groupId)
  return sessionId
}

export async function createSessionInGroupAndEnter(
  groupId: string,
  enter: (sessionId: string) => void,
): Promise<void> {
  const startedPath = window.location.pathname
  const sessionId = await createSessionInGroup(groupId)
  if (!sessionId) return
  if (window.location.pathname !== startedPath) return
  enter(sessionId)
}

export function useCreateSession() {
  const setMode = useSessionStore((state) => state.setMode)
  const [, navigate] = useLocation()

  const staged = useRef<StagedSend | null>(null)

  return useCallback(
    async ({
      text,
      attachments,
      isPlanningMode,
      isAppDevMode,
      model,
      thinkingEnabled,
      reasoningLevel,
      onUploadProgress,
      refs,
      topicAssetRefs,
      chatGroupId,
    }: CreateSessionParams) => {
      const identity = captureCreateIdentity()
      if (!identity) return { status: "discarded" as const }
      const intent = ""
      const mode = isPlanningMode ? "planning" : "executing"
      const key = JSON.stringify([draftKey(text, attachments), chatGroupId ?? null, topicAssetRefs ?? [], refs ?? []])
      const reusable =
        staged.current?.key === key &&
        staged.current.identity.userId === identity.userId &&
        staged.current.identity.epoch === identity.epoch
          ? staged.current
          : null
      if (staged.current && !reusable) staged.current = null

      try {
        let sessionId: string
        let sessionPath: string
        let bootstrapStarted = false

        if (reusable) {
          sessionId = reusable.sessionId
          sessionPath = reusable.sessionPath
        } else if (isAppDevMode) {
          if (refs?.some((ref) => ref.provider === "plugin")) throw new Error("软件工厂本次用不了所选插件条目，请移除后发送")
          const finalText = text
          const form = new FormData()
          form.set("description", "")
          form.set("original_requirement", finalText)
          form.set("refs", JSON.stringify(refs ?? []))
          form.set("excluded_computers", JSON.stringify(usePendingConnectorsStore.getState().excludedComputers))
          form.set("initial_mode", mode)
          if (reasoningLevel) form.set("reasoning_level", reasoningLevel)
          form.set("model", model || "")
          if (thinkingEnabled !== undefined) form.set("enable_thinking", String(thinkingEnabled))
          for (const attachment of attachments) form.append("files", attachment.file, attachment.name)
          const response = await apiFetch<CreateProjectResponse>("/api/agent-board/projects", {
            method: "POST",
            body: form,
          })
          ensureCreateIdentity(identity)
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
            chat_group_id: chatGroupId,
          })
          ensureCreateIdentity(identity)
          sessionId = result.session_id
          invalidateChatGroupQueries(chatGroupId)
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
              chat_group_id: chatGroupId,
              enable_thinking: thinkingEnabled,
            },
            mode,
          )
        }

        let uploadedFilePaths = reusable?.uploadedFilePaths ?? new Map<string, string>()

        if (!reusable && !bootstrapStarted && attachments.length > 0) {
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
          ensureCreateIdentity(identity)
          uploadedFilePaths = uploadedPathsById(attachments, result.results)
        }

        const finalText = text
        const message = buildMessageContent(
          finalText,
          attachments.map((attachment) => ({
            kind: "file" as const,
            name: attachment.name,
            mimeType: attachment.mimeType,
            uploadedPath: uploadedFilePaths.get(attachment.id),
          })),
        )
        patchSessionCaches(sessionId, { intent })
        setMode(sessionId, mode)

        if (!reusable) {
          staged.current = { key, sessionId, sessionPath, uploadedFilePaths, identity }
        }

        if (!bootstrapStarted) {
          // Optional catalog metadata: wait briefly, then continue with known
          // selections and persisted exclusions so a slow Hub cannot stall sending.
          await Promise.race([
            usePendingConnectorsStore.getState().loadDefaultPlugins(),
            new Promise((resolve) => setTimeout(resolve, DEFAULT_PLUGINS_WAIT_MS)),
          ])
          ensureCreateIdentity(identity)
        }
        const connectors = usePendingConnectorsStore.getState()
        if (!bootstrapStarted && (reusable || connectors.excludedComputers.length > 0)) {
          await connectors.applyExcludedComputers(sessionId)
        }
        ensureCreateIdentity(identity)
        const pendingPluginsToApply = bootstrapStarted ? [] : [...connectors.pendingPlugins]
        for (const ref of refs ?? []) {
          if (ref.provider !== "plugin") continue
          if (!pendingPluginsToApply.some((item) => item.name === ref.plugin)) pendingPluginsToApply.push({ name: ref.plugin, displayName: null, icon: null, iconSource: "account" })
        }
        if (!bootstrapStarted) {
          const ready = await connectors.prepareForFirstMessage(sessionId, pendingPluginsToApply)
          ensureCreateIdentity(identity)
          if (!ready) {
            return { status: "deferred" as const, sessionId }
          }
        }

        if (bootstrapStarted) {
          staged.current = null
          navigate(sessionPath)
          return { status: "sent" as const, sessionId }
        }
        if (pendingPluginsToApply.length > 0) {
          await connectors.activateForFirstMessage(
            sessionId,
            pendingPluginsToApply.map((entry) => entry.name),
          )
          ensureCreateIdentity(identity)
          usePendingConnectorsStore.setState({ pendingPlugins: [] })
          connectors.syncDefaultPlugins(connectors.defaultPlugins)
        }
        ensureCreateIdentity(identity)
        const accepted = await sendSessionMessage(sessionId, message, mode, undefined, {
          model: model || undefined,
          thinkingOverride: thinkingEnabled,
          reasoningLevel,
          refs,
          topicAssetRefs,
        })
        ensureCreateIdentity(identity)
        if (!accepted) throw new Error("消息未发送，请重试；已保留当前草稿和会话")
        staged.current = null
        navigate(sessionPath)
        return { status: "sent" as const, sessionId }
      } catch (error) {
        if (error instanceof CreateIdentityChanged) {
          staged.current = null
          return { status: "discarded" as const }
        }
        console.error("[home] failed to create session", error)
        throw error
      }
    },
    [navigate, setMode],
  )
}
