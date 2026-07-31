import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { MyTodosView } from "@/components/agent-board/MyTodosView"
import { CalendarClock, Kanban, ListTodo, Workflow } from "lucide-react"
import { Suspense, lazy, useState } from "react"
import { useLocation } from "wouter"

// ReactFlow 较大，任务树按需加载。
const TaskTreeView = lazy(async () => ({
  default: (await import("@/pages/TaskTreePage")).TaskTreeView,
}))

type TaskSubTab = "types" | "tree" | "time-line" | "my-todos"

const TABS: { key: TaskSubTab; label: string; icon: typeof Kanban }[] = [
  { key: "types", label: "看板", icon: Kanban },
  { key: "tree", label: "任务树", icon: Workflow },
  { key: "time-line", label: "时间线", icon: CalendarClock },
  { key: "my-todos", label: "我的待办", icon: ListTodo },
]

export function ProjectTasksView({
  projectId,
  currentUserId,
  subTab,
}: {
  projectId: string
  currentUserId?: string
  subTab: TaskSubTab
}) {
  const [, navigate] = useLocation()
  // tree / time-line 点任务 → 共享 modal 详情浮层（复用 AgentBoardPanel）。
  const [dialogTaskId, setDialogTaskId] = useState<number | null>(null)

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--background))]">
      <nav className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
        {TABS.map((t) => {
          const Icon = t.icon
          const active = subTab === t.key
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => navigate(`/p/${projectId}/tasks/${t.key}`)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-bold transition-colors ${
                active
                  ? "bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d] dark:text-[#7da2ff]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Icon size={15} />
              {t.label}
            </button>
          )
        })}
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
        {subTab === "types" ? (
          <AgentBoardPanel
            projectId={projectId}
            project={null}
            variant="columns"
            initialView="board"
            surface="embedded"
            hideHeader
          />
        ) : subTab === "tree" ? (
          <Suspense
            fallback={
              <div className="grid flex-1 place-items-center text-sm text-[hsl(var(--muted-foreground))]">
                加载任务树…
              </div>
            }
          >
            <TaskTreeView projectId={projectId} onTaskClick={setDialogTaskId} />
          </Suspense>
        ) : subTab === "time-line" ? (
          <AgentBoardPanel
            projectId={projectId}
            project={null}
            variant="columns"
            initialView="list"
            surface="embedded"
            hideHeader
            listChronological
          />
        ) : (
          <MyTodosView projectId={projectId} currentUserId={currentUserId} />
        )}
      </div>

      {dialogTaskId != null ? (
        <AgentBoardPanel
          projectId={projectId}
          project={null}
          variant="compact"
          externalDialogTaskId={dialogTaskId}
          onExternalDialogClose={() => setDialogTaskId(null)}
        />
      ) : null}
    </main>
  )
}
