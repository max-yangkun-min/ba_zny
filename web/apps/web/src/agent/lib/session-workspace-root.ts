let _getSessionWorkspaceRoot: ((sessionId: string) => string | null) | null = null

export function setSessionWorkspaceRootAccessor(fn: (sessionId: string) => string | null) {
  _getSessionWorkspaceRoot = fn
}

export function getSessionWorkspaceRoot(sessionId: string): string | null {
  return _getSessionWorkspaceRoot?.(sessionId) ?? null
}
