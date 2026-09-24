import { registerCreatedSession, type SessionInfo } from "@/agent"

export const APP_DEV_SOLUTION_ID = "app-dev"

/**
 * 服务端建项目时已经起了首轮：先把会话登记进 store 并标记「初始化中」，
 * 这样历史到达前项目页显示初始化进度，而不是空的对话。
 */
export function registerInitializingFactorySession(
  sessionId: string,
  session: Pick<SessionInfo, "intent"> & Partial<Pick<SessionInfo, "biz_role_id" | "is_persistent">>,
) {
  localStorage.setItem(`factory-session-initializing:${sessionId}`, String(Date.now()))
  const now = new Date().toISOString()
  // registerCreatedSession 传了 mode 会同时写入会话模式，不用再单独 setMode。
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
