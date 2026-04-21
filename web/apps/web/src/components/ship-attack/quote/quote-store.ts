import { create } from "zustand"

/**
 * 用户从某个步骤的"成果卡片头"或"关键输出"抓取的引用，附加到输入框上方作为
 * 追问时的上下文快照（R4）。
 *
 * 与 chat-draft-store 一样 session-scoped，不持久化（刷新即丢）。
 * step_number 为后续 whatif 重跑（R5）的 from_step 计算提供输入。
 */
export interface QuoteRef {
  id: string
  step_number: number
  card_title: string
  /** 引用颗粒度：整张卡片 vs. 仅关键输出清单 */
  section: "whole_card" | "key_outputs"
  /** chip 上显示的标签，如 "卡片" / "关键输出" */
  section_label: string
  /** 结构化数据源提取的文本（summary.md 正文 / 文件清单 join），不从 DOM 取 */
  content_snapshot: string
}

interface QuoteDraftState {
  drafts: Record<string, QuoteRef[]>
  add: (sessionId: string, quote: QuoteRef) => void
  remove: (sessionId: string, id: string) => void
  clear: (sessionId: string) => void
}

export const useQuoteDraftStore = create<QuoteDraftState>()((set) => ({
  drafts: {},
  add: (sessionId, quote) =>
    set((state) => {
      const current = state.drafts[sessionId] ?? []
      // 避免同一引用被重复添加（同步骤 + 同 section 视为重复）
      const exists = current.some(
        (q) => q.step_number === quote.step_number && q.section === quote.section,
      )
      if (exists) return state
      return {
        drafts: { ...state.drafts, [sessionId]: [...current, quote] },
      }
    }),
  remove: (sessionId, id) =>
    set((state) => {
      const current = state.drafts[sessionId]
      if (!current) return state
      const next = current.filter((q) => q.id !== id)
      if (next.length === current.length) return state
      return { drafts: { ...state.drafts, [sessionId]: next } }
    }),
  clear: (sessionId) =>
    set((state) => {
      if (!state.drafts[sessionId]) return state
      const next = { ...state.drafts }
      delete next[sessionId]
      return { drafts: next }
    }),
}))
