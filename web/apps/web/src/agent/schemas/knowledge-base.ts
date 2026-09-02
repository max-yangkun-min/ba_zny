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
})
export type KnowledgeBase = typeof KnowledgeBase.infer
