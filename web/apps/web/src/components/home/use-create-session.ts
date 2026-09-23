import {
  apiFetch,
  buildMessageContent,
  getSocket,
  type QuickScenario,
  sessionsApi,
  uploadFiles,
  useSessionStore,
} from "@/agent"
import { invalidateChatGroupQueries } from "../../agent/stores/session-store"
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
  runtime_type?: "sandbox"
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
  chatGroupId?: string
}

/**
 * 一次「发送」的结果。
 *
 * `deferred` 表示会话已经建好、但首条消息被暂停了（缺必填配置且用户还没填完）：
 * 调用方必须保留草稿，绝不能清空输入或再建第二个会话。
 */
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

/** 暂存一次已经建好的会话与上传结果，重试时不重复建会话、不重复上传。 */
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
  return apiFetch<CreateSessionResponse>("/api/sessions", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

/**
 * 在指定分组下开一个还没有首条消息的会话，返回会话 id。
 *
 * 侧栏分组行的「新建会话」走这条路：用户先落在新会话里，再决定说什么。建会话的
 * 请求字段跟发送那条路共用 `createBladeFrontendSession`，两处不会在 Solution、
 * 分组归属上分叉。
 */
export async function createSessionInGroup(groupId: string): Promise<string | null> {
  const identity = captureCreateIdentity()
  if (!identity) return null
  const { session_id: sessionId } = await createBladeFrontendSession({
    intent: "",
    model: null,
    solution_id: GENERAL_CHAT_SOLUTION_ID,
    chat_group_id: groupId,
    runtime_type: "sandbox",
  })
  if (!isCurrentCreateIdentity(identity)) return null
  const now = new Date().toISOString()
  useSessionStore.getState().registerCreatedSession({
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

/**
 * 建一个分组会话并进入它。
 *
 * 「进入」这一步由调用方给（桌面侧栏要顺手展开分组、移动端抽屉要先关抽屉），
 * 但**要不要**进入只在这一处判断：请求在飞的这段时间里用户可能已经从别的入口
 * 走掉了，换路由会把发起它的那份侧栏/抽屉整个换掉，这时候再导航就是把人从他
 * 刚去的地方拽回来。
 */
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

  // 一次「会话已建好、首条消息还没发出」的暂存：配置取消后用户再点发送，
  // 复用同一个会话与同一批上传结果，而不是又建一个会话、又传一遍文件。
  const staged = useRef<StagedSend | null>(null)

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
      chatGroupId,
    }: CreateSessionParams) => {
      const identity = captureCreateIdentity()
      if (!identity) return { status: "discarded" as const }
      const intent = ""
      const mode = isPlanningMode ? "planning" : "executing"
      const key = draftKey(text, attachments)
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
          // 上一次卡在配置上的草稿：会话与上传都已经就绪，只补做未完成的部分。
          sessionId = reusable.sessionId
          sessionPath = reusable.sessionPath
        } else if (isAppDevMode) {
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
          ...(chatGroupId ? { runtime_type: "sandbox" } : {}),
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

        if (!reusable && selectedScenario) {
          await writeSupportedSkillsFile(sessionId, selectedScenario)
          ensureCreateIdentity(identity)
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

        if (!reusable) {
          staged.current = { key, sessionId, sessionPath, uploadedFilePaths, identity }
          await usePendingConnectorsStore.getState().applyPendingComputers(sessionId)
          ensureCreateIdentity(identity)
        }

        // 首条消息前的最后一道关卡：待选插件先把配置准备好。缺必填项时这里会停下
        // 来等用户填，填完才提交激活——绝不先发消息再补配置，也不先写 active=true。
        // 草稿与编排都在 store 里（本 hook 在页面组件顶层被调用，拿不到只向下传的
        // context）。**必须在发送这一刻读**，不能在渲染期抓一份快照：页面组件并不
        // 订阅这个 store，用户「选插件 → 打字 → 发送」之间不一定有一次重渲染。
        const connectors = usePendingConnectorsStore.getState()
        const pendingPluginsToApply = bootstrapStarted ? [] : connectors.pendingPlugins
        if (pendingPluginsToApply.length > 0) {
          const ready = await connectors.prepareForFirstMessage(sessionId, pendingPluginsToApply)
          ensureCreateIdentity(identity)
          if (!ready) {
            // 保留草稿与已建好的会话，不发送首条消息；用户可以在连接器里移除待选项
            // 后直接再点发送，那时不会重复建会话。
            return { status: "deferred" as const, sessionId }
          }
        }

        if (bootstrapStarted) {
          // 软件工厂入口会在建项目时就把任务启动起来，没有"配置完再发首条消息"的位置。
          // 待选项在那边一律不可选（面板给出说明），所以这里不会静默丢东西。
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
          connectors.setPendingPlugins([])
        }
        ensureCreateIdentity(identity)
        staged.current = null
        navigate(sessionPath)
        getSocket().send(sessionId, message, mode, undefined, {
          model: model || undefined,
          thinkingOverride: thinkingEnabled,
          reasoningLevel,
          kbIds,
        })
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
    [navigate, registerCreatedSession, setMode, updateSessionIntent],
  )
}
