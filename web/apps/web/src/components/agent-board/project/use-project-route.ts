import { useEffect, useState } from "react"
import { useRoute, useSearch } from "wouter"
import { type ProjectTab, type ProjectView, TASK_TAB_KEYS, type TasksSubTab } from "./project-model"

export function useProjectRoute() {
  const [, paramsProjectTask] = useRoute("/p/:projectId/tasks/:taskId")
  const [, paramsProjectTasks] = useRoute("/p/:projectId/tasks")
  const [, paramsProjectChatSession] = useRoute("/p/:projectId/chat/:sessionId")
  const [, paramsProjectChat] = useRoute("/p/:projectId/chat")
  const [, paramsProjectGit] = useRoute("/p/:projectId/git")
  const [, paramsProjectFiles] = useRoute("/p/:projectId/files")
  const [, paramsProjectPublish] = useRoute("/p/:projectId/publish")
  const [, paramsProjectMembers] = useRoute("/p/:projectId/members")
  const [, paramsProjectMyTodos] = useRoute("/p/:projectId/my-todos")
  const [, paramsProjectHome] = useRoute("/p/:projectId")
  const search = useSearch()
  const projectId =
    paramsProjectTask?.projectId ??
    paramsProjectTasks?.projectId ??
    paramsProjectChatSession?.projectId ??
    paramsProjectChat?.projectId ??
    paramsProjectGit?.projectId ??
    paramsProjectFiles?.projectId ??
    paramsProjectPublish?.projectId ??
    paramsProjectMembers?.projectId ??
    paramsProjectMyTodos?.projectId ??
    paramsProjectHome?.projectId ??
    ""
  const activeTab: ProjectTab = paramsProjectTask || paramsProjectTasks
    ? "board"
    : paramsProjectGit
      ? "git"
      : paramsProjectFiles
        ? "code"
        : paramsProjectPublish
          ? "publish"
          : "chat"
  const urlSessionId = paramsProjectChatSession?.sessionId ?? null
  const taskSegment = paramsProjectTask?.taskId ?? ""
  const isTaskTabKeyword = (TASK_TAB_KEYS as readonly string[]).includes(taskSegment)
  const tasksSubTab: TasksSubTab | null = paramsProjectTasks
    ? "types"
    : isTaskTabKeyword
      ? (taskSegment as TasksSubTab)
      : null
  const routeTaskId =
    paramsProjectTask && !isTaskTabKeyword && /^\d+$/.test(taskSegment)
      ? Number(taskSegment)
      : null
  const searchParams = new URLSearchParams(search)
  const initialBoardView: "board" | "list" = searchParams.get("view") === "list" ? "list" : "board"
  const chatFocus: "start" | null = searchParams.get("focus") === "start" ? "start" : null
  const chatTurnId = searchParams.get("turn") || null
  const rightPanelParam = searchParams.get("right_panel") || undefined
  const draftFromUrl = searchParams.get("draft")?.trim() || ""
  const [chatDraft, setChatDraft] = useState<{ sessionId: string; text: string } | null>(() =>
    urlSessionId && draftFromUrl ? { sessionId: urlSessionId, text: draftFromUrl } : null,
  )
  useEffect(() => {
    if (!draftFromUrl || !urlSessionId || typeof window === "undefined") return
    setChatDraft({ sessionId: urlSessionId, text: draftFromUrl })
    const nextParams = new URLSearchParams(window.location.search)
    nextParams.delete("draft")
    const nextSearch = nextParams.toString()
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`,
    )
  }, [draftFromUrl, urlSessionId])
  const chatInitialDraft = chatDraft?.sessionId === urlSessionId ? chatDraft.text : ""
  const chatInitialDraftKey = chatDraft?.sessionId === urlSessionId ? chatDraft.sessionId : undefined
  const projectView: ProjectView | null = paramsProjectMembers
    ? "members"
    : paramsProjectMyTodos
      ? "my-todos"
      : tasksSubTab || routeTaskId
        ? "tasks"
        : null

  return {
    projectId,
    activeTab,
    urlSessionId,
    tasksSubTab,
    routeTaskId,
    initialBoardView,
    chatFocus,
    chatTurnId,
    rightPanelParam,
    chatInitialDraft,
    chatInitialDraftKey,
    isProjectHome: Boolean(paramsProjectHome),
    projectView,
  }
}
