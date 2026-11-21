import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { MyTodosView } from "@/components/agent-board/MyTodosView"
import { TaskTreeView } from "@/pages/TaskTreePage"
import { CalendarClock, Kanban, ListTodo, Workflow } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import type { BoardProject } from "./board/board-model"

type TaskSubTab = "types" | "tree" | "time-line" | "my-todos"

const TABS: { key: TaskSubTab; label: string; icon: typeof Kanban }[] = [
  { key: "types", label: "看板", icon: Kanban },
  { key: "tree", label: "任务树", icon: Workflow },
  { key: "time-line", label: "时间线", icon: CalendarClock },
  { key: "my-todos", label: "我的待办", icon: ListTodo },
]

export function ProjectTasksView({
  projectId,
  project,
  routeTaskId,
  currentUserId,
  subTab,
}: {
  projectId: string
  project: BoardProject
  routeTaskId: number | null
  currentUserId?: string
  subTab: TaskSubTab
}) {
  const [, navigate] = useLocation()
  const [dialogTaskId, setDialogTaskId] = useState<number | null>(null)

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <nav className="flex shrink-0 items-center gap-1 border-b border-border bg-card px-3 py-1.5">
        {TABS.map((t) => {
          const Icon = t.icon
          const active = subTab === t.key
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => navigate(`/p/${projectId}/tasks/${t.key}`)}
              className={`inline-flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[13px] font-semibold transition-colors ${
                active
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <Icon size={16} />
              {t.label}
            </button>
          )
        })}
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
        {subTab === "types" ? (
          <AgentBoardPanel
            projectId={projectId}
            project={project}
            variant="columns"
            initialView="board"
            routeBase={`/p/${projectId}/tasks`}
            initialTaskId={routeTaskId}
            surface="embedded"
            hideHeader
          />
        ) : subTab === "tree" ? (
          <TaskTreeView projectId={projectId} onTaskClick={setDialogTaskId} />
        ) : subTab === "time-line" ? (
          <AgentBoardPanel
            projectId={projectId}
            project={project}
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
          project={project}
          variant="compact"
          externalDialogTaskId={dialogTaskId}
          onExternalDialogClose={() => setDialogTaskId(null)}
        />
      ) : null}
    </main>
  )
}
