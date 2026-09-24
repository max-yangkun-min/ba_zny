import { apiFetchResponse } from "@/agent"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, CheckCircle2, Loader2, MessageSquare, User } from "lucide-react"
import { useLocation } from "wouter"
import { queryKeys } from "@/lib/query-keys"

const API = "/api/agent-board"

interface TodoTask {
  id: number
  title: string
  description: string
  status: "todo" | "running" | "review" | "done" | "archive"
  assignee_type: "user" | "agent"
  assignee_name: string
  assignee_display_name: string | null
  assignee_user_id: string | null
  session_id: string | null
  solution_id?: string | null
  origin_session_id: string | null
  origin_owner_user_id: string | null
}

async function fetchTasks(projectId: string): Promise<TodoTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

const STATUS_LABEL: Record<TodoTask["status"], string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

function buildTaskChatDraft(task: TodoTask): string {
  const lines = [`请处理看板任务 #${task.id}：${task.title.trim()}`]
  const description = task.description.trim()
  if (description) {
    lines.push("", "任务内容：", description)
  }
  return lines.join("\n")
}

export function MyTodosView({
  projectId,
  currentUserId,
}: {
  projectId: string
  currentUserId?: string
}) {
  const [, navigate] = useLocation()
  const tasksQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTasks(projectId),
    queryFn: () => fetchTasks(projectId),
    enabled: Boolean(projectId),
  })

  const tasks = tasksQuery.data ?? []
  const assignedToMe = tasks.filter(
    (t) =>
      t.assignee_type === "user" &&
      t.assignee_user_id === currentUserId &&
      t.status === "todo" &&
      !t.session_id,
  )
  // 待我确认：我是任务来源会话（origin_session）的拥有者；点进去回到 origin 对话确认。
  const toReview = tasks.filter(
    (t) => t.status === "review" && t.origin_owner_user_id === currentUserId,
  )

  const startTask = async (task: TodoTask) => {
    const resp = await apiFetchResponse(
      `${API}/projects/${projectId}/board-tasks/${task.id}/start`,
      { method: "POST" },
    )
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({ detail: "发起任务失败" }))
      window.alert(body.detail ?? "发起任务失败")
      return
    }
    const { session_id } = (await resp.json()) as { session_id: string }
    const params = new URLSearchParams({
      focus: "start",
      draft: buildTaskChatDraft(task),
    })
    window.location.href = `/p/${projectId}/chat/${session_id}?${params.toString()}`
  }

  return (
    <main className="min-w-0 flex-1 overflow-y-auto bg-[hsl(var(--background))]">
      <div className="w-full max-w-[1180px] px-4 py-5">
        {tasksQuery.isLoading ? (
          <div className="grid place-items-center py-16 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={18} className="animate-spin" />
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <section>
              <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-[hsl(var(--foreground))]">
                <User size={16} className="text-foreground" />
                指派给我的任务
                <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                  {assignedToMe.length}
                </span>
              </h2>
              {assignedToMe.length === 0 ? (
                <p className="rounded-[12px] border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))]/60 px-4 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                  暂时没有指派给你的任务
                </p>
              ) : (
                <div className="space-y-2">
                  {assignedToMe.map((task) => {
                    const canStart = task.status === "todo" && !task.session_id
                    return (
                      <div
                        key={task.id}
                        className="flex items-start gap-3 rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4"
                      >
                        <span className="shrink-0 rounded-[8px] bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                          #{task.id}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-semibold leading-5 text-[hsl(var(--foreground))]">
                            {task.title}
                          </div>
                          {task.description ? (
                            <div className="mt-1 line-clamp-2 text-[12px] leading-5 text-[hsl(var(--muted-foreground))]">
                              {task.description}
                            </div>
                          ) : null}
                        </div>
                        <span className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-2 py-1 text-[10px] font-semibold text-[hsl(var(--muted-foreground))]">
                          {STATUS_LABEL[task.status]}
                        </span>
                        {canStart ? (
                          <button
                            type="button"
                            onClick={() => void startTask(task)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-border bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                          >
                            <ArrowUpRight size={12} />
                            开始
                          </button>
                        ) : task.session_id ? (
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                isEliteDesignSession(task)
                                  ? eliteDesignStudioPath(task.session_id as string, projectId)
                                  : `/p/${projectId}/chat/${task.session_id}`,
                              )
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-[hsl(var(--border))] px-2.5 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                          >
                            <MessageSquare size={12} />
                            查看会话
                          </button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            <section>
              <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-[hsl(var(--foreground))]">
                <CheckCircle2 size={16} className="text-[hsl(var(--swf-warning))]" />
                待我确认的会话
                <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                  {toReview.length}
                </span>
              </h2>
              {toReview.length === 0 ? (
                <p className="rounded-[12px] border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))]/60 px-4 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                  暂时没有等待你确认的会话
                </p>
              ) : (
                <div className="space-y-2">
                  {toReview.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      onClick={() =>
                        navigate(
                          task.origin_session_id
                            ? `/p/${projectId}/chat/${task.origin_session_id}`
                            : `/p/${projectId}/tasks/${task.id}`,
                        )
                      }
                      className="flex w-full items-start gap-3 rounded-[12px] border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] p-4 text-left transition hover:border-[hsl(var(--swf-warning)/0.3)]"
                    >
                      <span className="shrink-0 rounded-[8px] bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                        #{task.id}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-semibold leading-5 text-[hsl(var(--foreground))]">
                          {task.title}
                        </div>
                        <div className="mt-1 text-[12px] text-[hsl(var(--muted-foreground))]">
                          执行人：
                          {task.assignee_display_name?.trim() || task.assignee_name || "未知"}
                        </div>
                      </div>
                      <span className="inline-flex shrink-0 items-center gap-1 self-center text-[12px] font-semibold text-[hsl(var(--swf-warning))]">
                        去确认 <ArrowUpRight size={14} />
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </main>
  )
}
