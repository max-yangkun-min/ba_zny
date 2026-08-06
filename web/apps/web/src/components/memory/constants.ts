/**
 * 单条记忆内容的长度上限，与后端 `MEMORY_CONTENT_MAX_LENGTH` 保持一致。
 * 后端超限会直接 422，所以这里只能等于、不能大于后端的值。
 */
export const MEMORY_CONTENT_MAX_LENGTH = 1000
