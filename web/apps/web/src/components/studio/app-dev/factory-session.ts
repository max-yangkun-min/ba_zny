import { registerCreatedSession, type SessionInfo } from "@/agent"

export const APP_DEV_SOLUTION_ID = "app-dev"

export function registerInitializingFactorySession(
  sessionId: string,
  session: Pick<SessionInfo, "intent"> & Partial<Pick<SessionInfo, "biz_role_id" | "is_persistent">>,
) {
  localStorage.setItem(`factory-session-initializing:${sessionId}`, String(Date.now()))
  const now = new Date().toISOString()
  registerCreatedSession(
    {
      id: sessionId,
      status: "created",
      created_at: now,
      updated_at: now,
      solution_id: APP_DEV_SOLUTION_ID,
      ...session,
    },
    "executing",
  )
}
