import { type } from "arktype"

/**
 * blade_hub `GET /api/kb` 返回的知识库条目（用户可见的库：自己的、被分享的、公共的）。
 * 输入框里 `@知识库` 的候选就来自这里。
 */
export const KnowledgeBase = type({
  id: "number",
  name: "string",
  "description?": "string | null",
  "visibility?": "'private' | 'shared' | 'public' | string",
  "owner_user_id?": "string | number | null",
  "doc_count?": "number | null",
  // bh CollectionOut 一直返回的字段，之前前端没消费所以没声明：已完成索引的文档数。
  "ready_count?": "number | null",
  // 知识库市场化后的字段：上架人显示名；当前用户是否已安装（自己的库恒 false）。
  "owner_name?": "string | null",
  "installed?": "boolean",
  // 库设置字段（GET /kb/{id} 才返回全量；上架状态机 visibility 还有 pending=审核中）。
  "auto_search?": "boolean",
  "agent_hint?": "string | null",
  "chunk_mode?": "'section' | 'fixed' | string",
  "user_dict?": "string | null",
  // 上架申请被驳回时 bh 记录的原因（回到 private 后仍保留展示）。
  "reject_reason?": "string | null",
})
export type KnowledgeBase = typeof KnowledgeBase.infer

/** 新建/更新库设置的请求体（bh CollectionCreate/CollectionUpdate 的公共子集）。 */
export interface KnowledgeBaseSettings {
  name: string
  description: string
  auto_search: boolean
  agent_hint: string
  chunk_mode: "section" | "fixed"
  user_dict: string
}

/** bh GET /kb/bos/files 返回的网盘条目。 */
export interface NetdiskFileItem {
  name: string
  path: string
  is_dir: boolean
  size?: number | null
  modified?: string | null
}

/** bh POST /kb/{id}/documents/from-bos 的响应（202）。 */
export interface NetdiskImportResult {
  documents: KnowledgeBaseDocument[]
  errors: { path: string; error: string }[]
}

/** bh POST /kb/{id}/refresh 的汇总计数。 */
export interface NetdiskRefreshSummary {
  queued?: number
  unchanged?: number
  source_missing?: number
  skipped?: number
  errors?: { path: string; error: string }[]
}

/** bh DocumentOut（经 /api-registry/kb/{id}/documents 透传）。 */
export interface KnowledgeBaseDocument {
  id: number
  kb_id?: number
  path?: string | null
  title?: string | null
  status?: string | null
  error?: string | null
  size?: number | null
  chunk_count?: number | null
  updated_at?: string | null
  reindexable?: boolean
  // upload=手动上传，bos=网盘导入。决定"重建索引"走 reindex 还是网盘 refresh。
  source_type?: "upload" | "bos" | string
}
