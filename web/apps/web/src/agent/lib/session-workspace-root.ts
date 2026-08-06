/**
 * 会话的真实工作目录，由 session-store 注入给需要归一化文件路径的地方。
 *
 * 这个模块刻意不导入任何东西：session-file-preview 会经 api/client 间接依赖回
 * session-store，accessor 放在那边会成环（模块初始化时 TDZ 报错）。
 */
let _getSessionWorkspaceRoot: ((sessionId: string) => string | null) | null = null

export function setSessionWorkspaceRootAccessor(fn: (sessionId: string) => string | null) {
  _getSessionWorkspaceRoot = fn
}

/** 工作目录还没同步到前端时返回 null，调用方要自己准备退路。 */
export function getSessionWorkspaceRoot(sessionId: string): string | null {
  return _getSessionWorkspaceRoot?.(sessionId) ?? null
}
