import { buildWhatIfPrompt, type MessageContent, sessionsApi, useChat, useSessionStore } from "@agent/core"
import { useCallback, useEffect, useState } from "react"
import { DRAFT_PLACEHOLDER_KEY, useChatDraftStore } from "../chat-draft-store"

type SessionMode = "planning" | "executing"

/**
 * 从 URL query 读 ship-attack 入口传入的 primary_skill_id（v2）。
 * 进入页面时用 `/ship-attack?skill=xxx` 形式带参；lazy create 的 session 绑到
 * 这个 skill 上。URL 无此参数时返回 null，ShipAttackShell 会在 unsupported
 * 态引导用户从 skill 入口新建会话。
 */
function readPrimarySkillIdFromUrl(): string | null {
  if (typeof window === "undefined") return null
  const raw = new URLSearchParams(window.location.search).get("skill")
  if (raw == null) return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 在 ship-attack hook 内部创建 session 时统一走这条路径：
 * - 走 sessionsApi.createSession 直接传 primary_skill_id
 * - 手动 registerCreatedSession + setActiveSession（替代 useSessionStore.createSession，
 *   后者目前签名没 primary_skill_id，避免改核心 store）
 */
async function createShipAttackSession(
  intent: string,
  primarySkillId: string | null,
): Promise<string> {
  const { session_id } = await sessionsApi.createSession(
    intent,
    undefined,
    primarySkillId,
  )
  const now = new Date().toISOString()
  const store = useSessionStore.getState()
  store.registerCreatedSession({
    id: session_id,
    intent,
    status: "created" as const,
    created_at: now,
    updated_at: now,
    primary_skill_id: primarySkillId,
  })
  store.setActiveSession(session_id)
  return session_id
}

export interface WhatifExtras {
  from_step: number
  quotes: Array<Record<string, unknown>>
  deprecate_entry_ids: string[]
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
  // activeSessionId 切到 newId（见 @agent/core session-store createSession 实现），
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
      const primarySkillId = readPrimarySkillIdFromUrl()
      // v2：ship-attack 不接受未绑定主 skill 的 session。无 ?skill= 入口参数时
      // 直接拒绝创建，引导用户从 skill 列表进入。避免"先创建未绑定 session、
      // 再落入 unsupported banner"的反复观感
      if (!primarySkillId) {
        throw new Error(
          "请从 skill 列表进入 ship-attack（URL 带 ?skill=xxx）；当前会话未绑定作战流程 skill",
        )
      }
      const intent = draftText.trim() || "新对话"
      const created = await createShipAttackSession(intent, primarySkillId)
      useSessionStore.getState().setMode(created, localMode)
      migrateToNewSession(created)
      return created
    },
    [localMode, migrateToNewSession],
  )

  const handleSend = useCallback(
    async (
      message: MessageContent,
      targetSessionIdHint?: string,
      whatif?: WhatifExtras,
    ) => {
      const outboundMessage = whatif ? buildWhatIfMessageContent(message, whatif) : message
      // Prefer the session id ChatInput just uploaded attachments into.
      let targetId = targetSessionIdHint ?? useSessionStore.getState().activeSessionId ?? null
      if (!targetId) {
        const primarySkillId = readPrimarySkillIdFromUrl()
        // v2：同 ensureSessionForUpload，未带 ?skill= 时拒绝创建
        if (!primarySkillId) {
          alert("请从 skill 列表进入 ship-attack 页面（URL 带 ?skill=xxx）")
          return
        }
        setCreating(true)
        try {
          const text = typeof message === "string" ? message : "新对话"
          targetId = await createShipAttackSession(text, primarySkillId)
          useSessionStore.getState().setMode(targetId, localMode)
          migrateToNewSession(targetId)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          alert(`创建对话失败: ${reason}`)
          setCreating(false)
          return
        } finally {
          setCreating(false)
        }
      }
      const extras = whatif ? { whatif } : undefined
      if (targetId === sessionId && !extras) {
        // useChat.send is the optimized in-process path; falls back to socket
        // only when we need to thread extras (whatif) through.
        send(outboundMessage, mode)
      } else {
        const { getSocket } = await import("@agent/core")
        getSocket().send(targetId, outboundMessage, mode, undefined, extras)
      }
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
