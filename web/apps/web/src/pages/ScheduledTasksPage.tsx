import { useState } from "react"
import { useParams, useSearch } from "wouter"
import { useQuery } from "@tanstack/react-query"
import { scheduledTasksApi } from "@/agent"
import { ChatView } from "@/agent/chat-host/ChatView"
import { UnifiedShell } from "@/components/layout/UnifiedShell"
import { CalendarView } from "./scheduled-tasks/CalendarView"
import { TasksView, TaskDetails } from "./scheduled-tasks/TasksView"

export function ScheduledTasksWorkspace({ sessionId }: { sessionId: string }) {
  const [tab, setTab] = useState<"tasks" | "calendar">("tasks")
  const [draft, setDraft] = useState({ text: "", key: 0 })
  const prepare = (text: string) => setDraft((current) => ({ text, key: current.key + 1 }))
  return (
    <UnifiedShell>
      <div className="flex h-full min-h-0 flex-col bg-background text-foreground lg:flex-row">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
            <div>
              <h1 className="text-xl font-semibold">定时任务</h1>
              <p className="mt-1 text-xs text-muted-foreground">
                最密半小时一次，七天后自动停止。发现情况时由助手处理。
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setTab("tasks")}
                aria-pressed={tab === "tasks"}
                className="rounded-md border border-border px-3 py-2 text-sm"
              >
                任务列表
              </button>
              <button
                type="button"
                onClick={() => setTab("calendar")}
                aria-pressed={tab === "calendar"}
                className="rounded-md border border-border px-3 py-2 text-sm"
              >
                日历
              </button>
            </div>
          </header>
          {tab === "calendar" ? (
            <CalendarView onCreate={() => prepare("我想新建一个定时任务：")} />
          ) : (
            <TasksView
              onCreate={() => prepare("我想新建一个定时任务：")}
              onEdit={(task) => prepare(`请修改定时任务「${task.title}」：`)}
            />
          )}
        </section>
        <section className="flex min-h-64 min-w-0 flex-1 flex-col border-t border-border lg:max-w-lg lg:border-l lg:border-t-0">
          <div className="border-b border-border px-5 py-3 text-sm font-medium">告诉助手想安排什么工作</div>
          <ChatView
            sessionId={sessionId}
            initialDraft={draft.text}
            initialDraftKey={String(draft.key)}
            placeholder="例如：每半小时检查新增发票，有新文件就整理成报表"
          />
        </section>
      </div>
    </UnifiedShell>
  )
}

export function ScheduledTaskDetailPage() {
  const { taskId } = useParams<{ taskId: string }>()
  const search = useSearch()
  const runId = new URLSearchParams(search).get("run")
  const task = useQuery({
    queryKey: ["scheduled-tasks", taskId],
    queryFn: () => scheduledTasksApi.getScheduledTask(taskId),
  })
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto bg-background p-5 text-foreground">
      {task.isLoading ? (
        <p>加载任务中…</p>
      ) : task.isError || !task.data ? (
        <p>任务不存在或无法访问。</p>
      ) : (
        <>
          <h1 className="mb-4 text-xl font-semibold">{task.data.title}</h1>
          <TaskDetails task={task.data} initialRunId={runId} />
        </>
      )}
    </div>
  )
}
