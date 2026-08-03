import { buildWhatIfPrompt, type ChatSendOptions, type MessageContent, sessionsApi, useChat, useSessionStore } from "@/agent"
import { useCallback, useEffect, useState } from "react"
import { DRAFT_PLACEHOLDER_KEY, useChatDraftStore } from "../chat-draft-store"

type SessionMode = "planning" | "executing"

/**
 * ship-attack v2 PR7：创建 ship-attack session 的统一入口。
 *
 * 新建 session 时 **不** 传 primary_skill_id，改为走 template_id="ship_attack"；
 * 后端 `_maybe_bind_first_skill` 会在用户在对话窗触发首个 skill 时自动写入
 * `bound_skill_id` + primary-skill.json（PR2）。
 *
 * 进入页面不再依赖 URL `?skill=xxx` 参数：
 * - `/ship-attack` 是一个通用工作区，首次进入三栏空骨架 + 空对话窗
 * - 首个 skill 由用户通过 `/` 斜杠或 LLM 意图识别触发
 */
async function createShipAttackSession(intent: string): Promise<string> {
  const { session_id } = await sessionsApi.createSession(
    intent,
    "ship_attack",
    null,
  )
  const now = new Date().toISOString()
  const store = useSessionStore.getState()
  store.registerCreatedSession({
    id: session_id,
    intent,
    status: "created" as const,
    created_at: now,
    updated_at: now,
    template_id: "ship_attack",
    primary_skill_id: null,
    bound_skill_id: null,
  })
  store.setActiveSession(session_id)
  return session_id
}

export interface WhatifExtras {
  from_step: number
  quotes: Array<Record<string, unknown>>
  deprecate_entry_ids: string[]
}

interface ShipAttackSendOptions extends ChatSendOptions {
  whatif?: WhatifExtras
}

function buildWhatIfMessageContent(message: MessageContent, whatif: WhatifExtras): MessageContent {
  const extractText = (content: MessageContent): string => {
    if (typeof content === "string") return content
    return content
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .filter((text) => text.length > 0)
      .join("\n")
  }

  const nonTextParts =
    typeof message === "string" ? [] : message.filter((part) => part.type !== "text")

  const canonicalPrompt = buildWhatIfPrompt({
    fromStep: whatif.from_step,
    quotes: whatif.quotes.map((quote) => ({
      stepNumber:
        typeof quote.step_number === "number" && Number.isFinite(quote.step_number)
          ? quote.step_number
          : null,
      label:
        typeof quote.section_label === "string"
          ? quote.section_label
          : typeof quote.section === "string"
            ? quote.section
            : "卡片",
      snapshot: typeof quote.content_snapshot === "string" ? quote.content_snapshot : "",
    })),
    userText: extractText(message),
  })

  if (typeof message === "string") return canonicalPrompt
  return [{ type: "text", text: canonicalPrompt }, ...nonTextParts]
}

/**
 * LeftPanel 和 FullscreenChatView 共用的发送逻辑 hook。
 *
 * 行为与原 `LeftPanel.handleSend` 完全对齐：
 * - 发送目标 session 的选择规则：targetSessionIdHint → 当前 activeSessionId → 创建新 session
 * - 附件上传 session 的一致性（ensureSessionForUpload）
 * - 在非当前 session 上发送时走 socket.send，而不是 useChat.send
 *
 * 抽出目的（PR3 R3.7）：让三栏和全屏的两个 ChatInput 实例共用同一套发送
 * 业务，避免重复实现。
 *
 * draftKey 管理（Fix PR3 α）：
 * - draftKey 存在 useChatDraftStore 里（全局单例），而非 hook 本地 state，
 *   因为 LeftPanel 和 FullscreenChatView 两个实例必须看到同一份 key，否则
 *   在一个实例里 migrate 后另一个实例仍会读错草稿槽
 * - createSession 成功后主动 migrate：把 "__draft__" 名下的草稿/附件搬到新
 *   session key 并原子切 draftKey；配合 ChatInput reverse-sync 的 "非空 →
 *   空跳过" guard，消除发送过程中短暂的 "external 变空" 导致的 internal 丢失
 * - 用户主动切 session（成果表切换）时走 useEffect 的懒同步，不 migrate
 */
export function useShipAttackSend() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const storeMode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? null) : null))
  const migrateDraftKey = useChatDraftStore((s) => s.migrateDraftKey)
  const setDraftKey = useChatDraftStore((s) => s.setDraftKey)
  const draftKey = useChatDraftStore((s) => s.draftKey)
  const [localMode, setLocalMode] = useState<SessionMode>("executing")
  const mode = storeMode ?? localMode

  const effectiveSessionId = sessionId ?? ""
  const { isStreaming, send, stop } = useChat(effectiveSessionId)
  const [creating, setCreating] = useState(false)

  // Lazy sync：用户主动切到另一个 session 时把 draftKey 跟上。createSession
  // 路径里我们会先一步调 migrateDraftKey，此时这个 effect 看到 draftKey 已
  // 经等于 sessionId，no-op。
  useEffect(() => {
    const nextKey = sessionId ?? DRAFT_PLACEHOLDER_KEY
    if (draftKey !== nextKey) {
      setDraftKey(nextKey)
    }
  }, [sessionId, draftKey, setDraftKey])

  const toggleMode = useCallback(() => {
    if (sessionId) {
      useSessionStore.getState().togglePlanningMode(sessionId)
    } else {
      setLocalMode((prev) => (prev === "planning" ? "executing" : "planning"))
    }
  }, [sessionId])

  // createSession 完成后立刻 migrate；migrateDraftKey 内部会同时更新 draftKey。
  // 必须紧跟 createSession 之后同步调用，因为 createSession 内部已经把
  // activeSessionId 切到 newId（见 @/agent session-store createSession 实现），
  // 而 ChatInput 的 reverse-sync useEffect 在下一个 commit 才会跑——把 migrate
  // 放在这里能保证 store 的 drafts[newKey] 就位后再让 external value 变化。
  const migrateToNewSession = useCallback(
    (newSessionId: string) => {
      migrateDraftKey(DRAFT_PLACEHOLDER_KEY, newSessionId)
    },
    [migrateDraftKey],
  )

  const ensureSessionForUpload = useCallback(
    async (draftText: string) => {
      const existing = useSessionStore.getState().activeSessionId
      if (existing) return existing
      // v2 PR7：新建 ship-attack session 不再依赖 URL ?skill= 参数；
      // skill 的绑定由后端在用户触发首个 skill 工具时自动完成。
      const intent = draftText.trim() || "新对话"
      const created = await createShipAttackSession(intent)
      useSessionStore.getState().setMode(created, localMode)
      migrateToNewSession(created)
      return created
    },
    [localMode, migrateToNewSession],
  )

  const handleSend = useCallback(
    async (
      message: MessageContent,
      options?: ShipAttackSendOptions,
    ) => {
      const {
        targetSessionId: targetSessionIdHint,
        whatif,
        model,
        thinkingOverride,
        reasoningLevel,
      } = options ?? {}
      const outboundMessage = whatif ? buildWhatIfMessageContent(message, whatif) : message
      // Prefer the session id ChatInput just uploaded attachments into.
      let targetId = targetSessionIdHint ?? useSessionStore.getState().activeSessionId ?? null
      if (!targetId) {
        setCreating(true)
        try {
          const text = typeof message === "string" ? message : "新对话"
          targetId = await createShipAttackSession(text)
          useSessionStore.getState().setMode(targetId, localMode)
          migrateToNewSession(targetId)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          alert(`创建对话失败: ${reason}`)
          setCreating(false)
          return false
        } finally {
          setCreating(false)
        }
      }
      const hasExtras =
        !!model || typeof thinkingOverride === "boolean" || !!reasoningLevel || !!whatif
      const extras = hasExtras
        ? { model: model || undefined, thinkingOverride, reasoningLevel, whatif }
        : undefined
      if (targetId === sessionId && !whatif) {
        return send(outboundMessage, mode, undefined, extras)
      }
      const { getSocket } = await import("@/agent")
      return getSocket().send(targetId, outboundMessage, mode, undefined, extras)
    },
    [sessionId, send, mode, localMode, migrateToNewSession],
  )

  return {
    sessionId,
    draftKey,
    mode,
    toggleMode,
    handleSend,
    ensureSessionForUpload,
    isStreaming: isStreaming || creating,
    stop,
  }
}
