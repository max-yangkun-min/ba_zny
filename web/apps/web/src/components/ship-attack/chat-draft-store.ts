import type { FileComposerAttachment } from "@agent/core/chat"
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
interface ChatDraftState {
  drafts: Record<string, string>
  attachments: Record<string, FileComposerAttachment[]>
  setDraft: (sessionId: string, value: string) => void
  setAttachments: (sessionId: string, value: FileComposerAttachment[]) => void
  clearAll: (sessionId: string) => void
}

export const useChatDraftStore = create<ChatDraftState>()((set) => ({
  drafts: {},
  attachments: {},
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
}))
