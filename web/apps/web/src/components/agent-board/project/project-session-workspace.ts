export interface ProjectSessionWorkspace {
  session_id: string
  workspace_path?: string | null
  created_at?: string
  updated_at?: string
  solution_id?: string
  biz_role_id?: string
  viewer_role?: "owner" | "viewer"
}

export function applyProjectSessionWorkspace(
  session: ProjectSessionWorkspace | null,
  patchSession: (sessionId: string, patch: { workspace_path: string }) => void,
  hasSession: (sessionId: string) => boolean,
  upsertSession?: (session: {
    id: string
    intent: string
    status: "created"
    created_at: string
    updated_at: string
    workspace_path: string
    solution_id?: string
    biz_role_id?: string
    viewer_role?: "owner" | "viewer"
  }) => void,
) {
  if (!session?.session_id || !session.workspace_path) return
  if (hasSession(session.session_id)) {
    patchSession(session.session_id, { workspace_path: session.workspace_path })
    return
  }
  upsertSession?.({
    id: session.session_id,
    intent: "",
    status: "created",
    created_at: session.created_at ?? new Date().toISOString(),
    updated_at: session.updated_at ?? new Date().toISOString(),
    workspace_path: session.workspace_path,
    solution_id: session.solution_id,
    biz_role_id: session.biz_role_id,
    viewer_role: session.viewer_role,
  })
}
