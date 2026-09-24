import type { MessageContent } from "@/agent"
import type { AgentBoardProject, AgentBoardSession } from "@/components/agent-board/api/types"

export const APP_DEV_SOLUTION_ID = "app-dev"
const PROJECT_BRIDGE_KEY_PREFIX = "agent-board-project-session-init"

export type ProjectTab = "chat" | "board" | "code" | "git" | "publish"
export type ProjectView = "members" | "my-todos" | "tasks"
/** `/p/:id/tasks/<段>` 里的页签关键字；其余段是数字任务 id（任务详情）。 */
export const TASK_TAB_KEYS = ["tree", "types", "time-line", "my-todos"] as const
export type TasksSubTab = (typeof TASK_TAB_KEYS)[number]

const BIZ_ROLE_DISPLAY_NAME: Record<string, string> = {
  default: "开发智能体",
}

export function displayBizRole(bizRoleId: string): string {
  return BIZ_ROLE_DISPLAY_NAME[bizRoleId] ?? bizRoleId
}

export function isWorkerTaskSession(session: Pick<AgentBoardSession, "session_type">) {
  return session.session_type === "agent_board_task"
}

export function getProjectDisplayName(project: AgentBoardProject | null | undefined) {
  const rawName = project?.name?.trim()
  if (!rawName) return "未命名项目"
  const head = rawName.split(/[：:]/)[0]?.trim() || rawName
  const cleaned = head
    .replace(/[-_]?UI[-_]?\d+/i, "")
    .replace(/[：:\-_\s]+$/g, "")
    .trim()
  return cleaned || head
}

export function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

export function stashBridgePayload(sessionId: string, payload: { draftAppend?: string | null }) {
  if (typeof window === "undefined") return
  localStorage.setItem(`${PROJECT_BRIDGE_KEY_PREFIX}:${sessionId}`, JSON.stringify(payload))
}

export function getMessageContentText(content: MessageContent): string {
  if (typeof content === "string") return content.trim()
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim()
}
