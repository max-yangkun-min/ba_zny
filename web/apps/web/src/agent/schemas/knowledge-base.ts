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
  // BA 列表补的结果：Hub `/api/auth/me` 的 `id` 是否等于这条 `owner_user_id`。
  // 那个 id 是 Hub 内部用户 id，不是 BA `/api/auth/me` 的 `id`。
  "can_open_documents?": "boolean",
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
  // 存放位置：local=Blade 本机索引；其余是外部知识库平台的引擎名（weknora…）。
  // 外部库的文档在平台侧解析检索，没有本机的切片 / 词典设置，也不能上架到市场。
  "engine?": "string",
  "platform_id?": "number | null",
  "platform_name?": "string | null",
  // 这个库能收的扩展名（本机按解析器，外部按引擎能力表）。只有详情接口返回，
  // 列表不带；空数组表示这一侧没给出限制，前端就不要自己拦。
  "supported_ext?": "string[]",
})
export type KnowledgeBase = typeof KnowledgeBase.infer

/** 库是否存放在外部平台。engine 缺省（老 bh 不返回这个字段）按本机算。 */
export const isExternalKb = (kb?: Pick<KnowledgeBase, "engine"> | null) =>
  (kb?.engine ?? "local") !== "local"

/** bh GET /kb/platforms 的条目：管理员登记并探测通过的外部平台，不含配置。 */
export interface KnowledgeBasePlatform {
  id: number
  engine: string
  name: string
}

/** 新建/更新库设置的请求体（bh CollectionCreate/CollectionUpdate 的公共子集）。 */
export interface KnowledgeBaseSettings {
  name: string
  description: string
  auto_search: boolean
  agent_hint: string
  chunk_mode: "section" | "fixed"
  user_dict: string
  /** 只在新建时有意义：给了就把库建到这个外部平台上（bh CollectionUpdate 不收这个字段）。 */
  platform_id?: number | null
}

/**
 * 建库 / 改设置的请求体：除名称外都可选。
 * 外部库没有本机的切片方式和词典，那两个字段整个不传，让 bh 用默认值。
 */
export type KnowledgeBaseSettingsInput = Partial<KnowledgeBaseSettings> &
  Pick<KnowledgeBaseSettings, "name">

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

/** bh DocumentOut（经 /api/registry/kb/{id}/documents 透传）。 */
export interface KnowledgeBaseDocument {
  id: number
  kb_id?: number
  path?: string | null
  title?: string | null
  status?: string | null
  error?: string | null
  size?: number | null
  chunk_count?: number | null
  index_stage?: string | null
  processed_pages?: number | null
  total_pages?: number | null
  updated_at?: string | null
  reindexable?: boolean
  // upload=手动上传，bos=网盘导入。决定"重建索引"走 reindex 还是网盘 refresh。
  source_type?: "upload" | "bos" | string
}
