import { create } from "zustand"

/**
 * 用户从某个步骤卡片抓取的引用，附加到输入框上方作为追问/重跑上下文快照。
 *
 * ship-attack v2 PR6（需求 R4）：引用粒度由"整卡 content_snapshot"收敛为两类：
 * - "结论"（kind="conclusion"）：summary.md 正文，挂在阶段总结区旁
 * - "文件"（kind="file"）：单个关键输出文件，每个文件独立按钮
 *
 * 两类都保留 `content_snapshot` + `section_label` 兼容后端 whatif_rerun.py 的
 * 字典读取（`q.get("content_snapshot")` / `q.get("section_label")`），无需
 * 改动后端协议。与 chat-draft-store 一样 session-scoped，不持久化（刷新即丢）。
 */
interface QuoteBase {
  id: string
  step_number: number
  stageId: string | null
  card_title: string
  /** 后端 whatif_rerun.py 消费此字段；conclusion = summary 正文，file = 文件名 */
  content_snapshot: string
  /** 前端 chip / 后端标注都显示；conclusion = "结论"，file = "文件: xxx" */
  section_label: string
}

export interface ConclusionQuote extends QuoteBase {
  kind: "conclusion"
}

export interface FileQuote extends QuoteBase {
  kind: "file"
  /** 相对 workspace 的文件路径，用于重跑时精确定位 */
  file_path: string
  file_name: string
}

export type QuoteRef = ConclusionQuote | FileQuote

interface QuoteDraftState {
  drafts: Record<string, QuoteRef[]>
  add: (sessionId: string, quote: QuoteRef) => void
  remove: (sessionId: string, id: string) => void
  reorder: (sessionId: string, sourceId: string, targetId: string) => void
  clear: (sessionId: string) => void
}

/**
 * 判断两条引用是否指向"同一目标"。用于去重：
 * - 两条 conclusion：同一 step 的 summary，视为重复
 * - 两条 file：同一 step + 同一 file_path，视为重复
 * - 不同 kind：不视为重复（用户可能同时引用某步骤的结论 + 某文件）
 */
function isSameTarget(a: QuoteRef, b: QuoteRef): boolean {
  if (a.kind !== b.kind) return false
  if (a.step_number !== b.step_number) return false
  if (a.stageId !== b.stageId) return false
  if (a.kind === "file" && b.kind === "file") {
    return a.file_path === b.file_path
  }
  return true
}

export const useQuoteDraftStore = create<QuoteDraftState>()((set) => ({
  drafts: {},
  add: (sessionId, quote) =>
    set((state) => {
      const current = state.drafts[sessionId] ?? []
      if (current.some((q) => isSameTarget(q, quote))) return state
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
  reorder: (sessionId, sourceId, targetId) =>
    set((state) => {
      const current = state.drafts[sessionId]
      if (!current || sourceId === targetId) return state
      const sourceIndex = current.findIndex((q) => q.id === sourceId)
      const targetIndex = current.findIndex((q) => q.id === targetId)
      if (sourceIndex < 0 || targetIndex < 0) return state
      const next = [...current]
      const [moved] = next.splice(sourceIndex, 1)
      next.splice(targetIndex, 0, moved)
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
