import type { FileComposerAttachment } from "@blade-hq/agent-kit/chat"
import { create } from "zustand"

/**
 * Session-scoped 草稿 store，实现 ship-attack 三栏 ↔ 全屏视图的 ChatInput
 * 草稿/附件共享（R3.8）。
 *
 * 仅作"持久化侧通道"：ChatInput 内部 useState 仍是 tiptap editor 的主数据源，
 * 本 store 只在两个 ChatInput 实例之间传递值，让用户切换视图后看到同一份
 * 未发送草稿 + 未发送附件。
 *
 * 不持久化到 localStorage —— 刷新页面时即清空，符合"草稿"语义。
 */
export const DRAFT_PLACEHOLDER_KEY = "__draft__"

interface ChatDraftState {
  drafts: Record<string, string>
  attachments: Record<string, FileComposerAttachment[]>
  /**
   * Stable draft key used by BOTH LeftPanel and FullscreenChatView。放在 store
   * 而不是 hook state：两个组件实例需要看到同一个 key，否则 migrate 在一个
   * 实例里发生，另一个实例仍使用旧 key 就会读到错误的草稿槽。
   * 初始值 `__draft__`，通过 `setDraftKey` / `migrateDraftKey` 更新。
   */
  draftKey: string
  setDraft: (sessionId: string, value: string) => void
  setAttachments: (sessionId: string, value: FileComposerAttachment[]) => void
  clearAll: (sessionId: string) => void
  /**
   * 单纯切 draftKey（比如用户主动切 session）。
   * 不搬数据；旧 key 下的草稿保留在 store 里直到显式 clearAll。
   */
  setDraftKey: (key: string) => void
  /**
   * 把 oldKey 名下的草稿/附件原子地搬到 newKey，并把 draftKey 更新成 newKey。
   *
   * 用途：用户在 "__draft__"（无 session 状态）下写了草稿/挂了附件，然后点发送
   * 触发 createSession。此时必须把原有草稿的引用带到新 session 的 key 上，
   * 并让所有订阅者同步看到新 key，否则 ChatInput 会观察到 external 变成空值
   * 并反向清空自己的 internal state，正在进行的上传也会丢。
   *
   * 行为：若 newKey 已有值，**以 oldKey 为准覆盖**（新创建的 session 天然空，
   * 不应有冲突；若真有冲突也说明是 oldKey 上的"活"草稿，应该带走）。
   */
  migrateDraftKey: (oldKey: string, newKey: string) => void
}

export const useChatDraftStore = create<ChatDraftState>()((set) => ({
  drafts: {},
  attachments: {},
  draftKey: DRAFT_PLACEHOLDER_KEY,
  setDraftKey: (key) =>
    set((state) => (state.draftKey === key ? state : { draftKey: key })),
  setDraft: (sessionId, value) =>
    set((state) => {
      // 值不变时返回原 state，避免无意义的订阅通知
      if (state.drafts[sessionId] === value) return state
      return { drafts: { ...state.drafts, [sessionId]: value } }
    }),
  setAttachments: (sessionId, value) =>
    set((state) => {
      if (state.attachments[sessionId] === value) return state
      return { attachments: { ...state.attachments, [sessionId]: value } }
    }),
  clearAll: (sessionId) =>
    set((state) => {
      const nextDrafts = { ...state.drafts }
      const nextAttachments = { ...state.attachments }
      delete nextDrafts[sessionId]
      delete nextAttachments[sessionId]
      return { drafts: nextDrafts, attachments: nextAttachments }
    }),
  migrateDraftKey: (oldKey, newKey) =>
    set((state) => {
      if (oldKey === newKey) {
        return state.draftKey === newKey ? state : { draftKey: newKey }
      }
      const hasOldDraft = Object.hasOwn(state.drafts, oldKey)
      const hasOldAttachments = Object.hasOwn(state.attachments, oldKey)

      const nextDrafts = { ...state.drafts }
      const nextAttachments = { ...state.attachments }
      if (hasOldDraft) {
        nextDrafts[newKey] = nextDrafts[oldKey]
        delete nextDrafts[oldKey]
      }
      if (hasOldAttachments) {
        nextAttachments[newKey] = nextAttachments[oldKey]
        delete nextAttachments[oldKey]
      }
      return {
        drafts: nextDrafts,
        attachments: nextAttachments,
        draftKey: newKey,
      }
    }),
}))
