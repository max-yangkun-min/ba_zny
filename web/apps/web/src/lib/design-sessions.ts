
export const ELITE_DESIGN_SOLUTION_ID = "elite-design"

interface SessionLike {
  solution_id?: string | null
}

export function isEliteDesignSession(session: SessionLike): boolean {
  return (session.solution_id ?? "") === ELITE_DESIGN_SOLUTION_ID
}

export function eliteDesignStudioPath(
  sessionId: string,
  projectId?: number | string | null,
): string {
  const session = encodeURIComponent(sessionId)
  if (projectId === undefined || projectId === null || `${projectId}`.trim() === "") {
    return `/elite-design/${session}`
  }
  return `/p/${encodeURIComponent(`${projectId}`)}/elite-design/${session}`
}
