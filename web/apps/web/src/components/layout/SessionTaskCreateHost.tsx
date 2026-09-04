import { apiFetch } from "@/agent"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { appDevBoardProjectQueryKey, type AppDevBoardProject } from "./app-dev-board-project"

/**
 * 聊天输入框「+」菜单里的「后台创建衍生任务」的落点。
 *
 * 只在用户点了那一项之后才去取看板——而且这里用会创建的那条路径（不带
 * `create=false`）：用户明确要建任务，这时候给这个对话开一块看板正是他要的，
 * 和页签那个只读探测的判断不一样。
 */
export function SessionTaskCreateHost({ sessionId }: { sessionId: string | null }) {
  const [project, setProject] = useState<AppDevBoardProject | null>(null)
  const [pending, setPending] = useState(false)
  const queryClient = useQueryClient()

  const close = useCallback(() => setProject(null), [])

  useEffect(() => {
    // 切会话时收起，别把上一个对话的建卡弹层留在屏幕上。
    setProject(null)
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ commandId?: string; sessionId?: string }>).detail
      if (detail?.commandId !== "create_board_task") return
      if (detail.sessionId && detail.sessionId !== sessionId) return
      setPending(true)
      void apiFetch<AppDevBoardProject>(
        `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/task-container`,
      )
        .then((next) => {
          setProject(next)
          // 页签那个只读探测这时候可能还缓存着"没有看板"，直接把结果塞给它，
          // 否则用户建完任务还要等下一轮轮询才看到页签出现。
          queryClient.setQueryData(appDevBoardProjectQueryKey(sessionId), next)
        })
        .catch(() => toast.error("这个对话暂时不能创建后台任务"))
        .finally(() => setPending(false))
    }
    window.addEventListener("blade:session-action", onAction)
    return () => window.removeEventListener("blade:session-action", onAction)
  }, [queryClient, sessionId])

  if (!sessionId || !project) return null
  return (
    <AgentBoardPanel
      key={`${sessionId}-${project.id}-${pending ? "loading" : "ready"}`}
      projectId={String(project.id)}
      project={project}
      variant="compact"
      currentSessionId={sessionId}
      externalCreate
      externalCreateOriginSessionId={sessionId}
      onExternalDialogClose={close}
    />
  )
}
