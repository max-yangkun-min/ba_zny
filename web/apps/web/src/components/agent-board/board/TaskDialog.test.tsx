// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { queryKeys } from "@/lib/query-keys"
import { fetchBoardTasks } from "../api/board-tasks"
import type { BoardTask } from "../api/types"
import { BOARD_COLUMNS } from "./board-model"
import { BoardColumns } from "./BoardColumns"
import { TaskDialog } from "./TaskDialog"
import { useBoardTaskMutations, useTaskDialog } from "./use-task-dialog"

const request = vi.hoisted(() => vi.fn())
vi.mock("@/agent", () => ({
  apiFetchResponse: request,
  MarkdownContent: ({ children }: { children: string }) => <p>{children}</p>,
  sessionsApi: { getSessionTurnsPage: vi.fn() },
}))

const project = { id: 12, name: "财务项目", description: "", user_id: "owner", workspace_path: "/root/project" }
const endedTask: BoardTask = {
  id: 5, project_id: 12, title: "复核账目", description: "核对三个月数据", status: "ended", assignee_type: "agent",
  assignee_name: "财务助手", assignee_user_id: null, agent_config_id: null, origin_session_id: null,
  origin_owner_user_id: "owner", session_id: "ledger", solution_id: null, biz_role_id: null,
  history_available: true, runtime_description: "发现两笔重复记录", created_at: "", updated_at: "",
  execution_json: JSON.stringify({ branch: "finance/ledger", commit_count: 1, diffstat: "ledger.csv | 2 +-",
    uncommitted_status: "?? draft.csv", worktree_root: "/root/.blade/worktrees/12/task" }),
}

function BoardFixture() {
  const { data: tasks = [] } = useQuery({
    queryKey: queryKeys.agentBoard.boardTasks("12"),
    queryFn: () => fetchBoardTasks("12"),
  })
  const mutations = useBoardTaskMutations("12")
  const dialog = useTaskDialog({
    projectId: "12", isConversationBoard: false, tasks, agentConfigs: [], projectMembers: [],
    sessionStatusById: {}, taskRuntimeByTaskId: {}, mutations, currentSessionId: null,
    initialTaskId: null, externalDialogTaskId: null, externalCreate: false, externalCreateOriginSessionId: null,
  })
  return (
    <>
      <BoardColumns projectId="12" tasks={tasks}
        boardColumns={BOARD_COLUMNS.map((column) => ({ ...column, items: tasks.filter((task) => task.status === column.key) }))}
        taskRuntimeByTaskId={{}} isConversationBoard={false} startingTaskId={null}
        onCreateTask={dialog.openCreateDialog} onCardClick={dialog.handleCardClick} onStartTask={() => {}} onMoveTask={() => {}}
      />
      <TaskDialog dialog={dialog} project={project} isConversationBoard={false} isRouteTaskDetail currentUserId="owner" />
    </>
  )
}

it.each([true, false])("opens a four-column board task and respects history availability (%s)", async (historyAvailable) => {
  let task = { ...endedTask, history_available: historyAvailable }
  request.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/events")) return Response.json([])
    if (url.endsWith("/rework")) {
      task = { ...task, status: "running" }
      return Response.json(task)
    }
    if (init?.method === "PATCH") {
      task = { ...task, status: "archive", workspace_cleanup_url: `${url}/cleanup` }
      return Response.json(task)
    }
    if (url.endsWith("/cleanup")) {
      task = { ...task, execution_json: "{}", workspace_cleanup_url: undefined }
      return Response.json({ removed: true })
    }
    return Response.json([task])
  })
  const queryClient = new QueryClient()
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label)
    expect(button, label).toBeTruthy()
    await act(async () => button?.click())
  }
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><BoardFixture /></QueryClientProvider>))
    await vi.waitFor(() => expect(container.textContent).toContain("复核账目"))
    expect(Array.from(container.querySelectorAll("section strong"), (node) => node.textContent)).toEqual([
      "待办", "进行中", "已结束", "已归档",
    ])
    await click("复核账目")
    expect(container.textContent).toContain("发现两笔重复记录")
    expect(container.textContent).toContain("有未提交的改动")
    expect(container.textContent).toContain("finance/ledger")
    if (historyAvailable) {
      expect(container.querySelector('a[href="/p/12/chat/ledger"]')).toBeTruthy()
      const input = container.querySelector("textarea") as HTMLTextAreaElement
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "核对银行流水")
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await click("继续追问")
      expect(request).toHaveBeenCalledWith("/api/agent-board/projects/12/board-tasks/5/rework", expect.objectContaining({
        method: "POST", body: JSON.stringify({ message: "核对银行流水" }),
      }))
    } else {
      expect(container.textContent).toContain("历史会话不可用")
      expect(container.textContent).not.toContain("继续追问")
      await click("归档")
      await vi.waitFor(() => expect(container.textContent).toContain("工作目录保留在 /root/.blade/worktrees/12/task"))
      await click("清理工作目录")
      expect(request.mock.calls.some(([url]) => url.endsWith("/cleanup"))).toBe(false)
      await click("确认清理")
      expect(request).toHaveBeenCalledWith("/api/agent-board/projects/12/board-tasks/5/cleanup", expect.objectContaining({
        method: "POST", body: JSON.stringify({ confirm_dirty: true }),
      }))
      await vi.waitFor(() => expect(container.textContent).not.toContain("工作目录保留在"))
    }
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
    container.remove()
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})
