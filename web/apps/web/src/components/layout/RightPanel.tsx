import {
  type ActiveRightTab,
  getSocket,
  useBackgroundTasks,
  useChatStore,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@agent/core"
import { PlanVisualization, extractLatestPlanMessages } from "@agent/core/plan"
import { Eye, FileText, Info, PanelRightOpen } from "lucide-react"
import { useCallback, useMemo } from "react"
import { PreviewPanel } from "../preview/PreviewPanel"

const TABS: [ActiveRightTab, string][] = [
  ["situation", "态势 + 规划"],
  ["preview", "预览"],
]
const EMPTY_MESSAGES: never[] = []

function TabBar({ tab, setTab }: { tab: ActiveRightTab; setTab: (tab: ActiveRightTab) => void }) {
  return (
    <div className="flex border-b border-[hsl(var(--border))] bg-black/40 px-3">
      {TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          className={`relative px-3 py-2.5 text-xs font-medium transition-colors ${
            tab === id
              ? "text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          {label}
          {tab === id && <span className="absolute inset-x-2 bottom-0 h-px bg-emerald-400" />}
        </button>
      ))}
    </div>
  )
}

export function RightPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const tab = useUiStore((state) => state.activeRightTab)
  const setTab = useUiStore((state) => state.setActiveRightTab)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)

  const needsSession = tab === "situation" && !activeSessionId

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tab={tab} setTab={setTab} />
      <div className="min-h-0 flex-1">
        {needsSession ? (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="右侧会显示态势简报、规划进度和文件预览。"
          />
        ) : tab === "preview" ? (
          <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
        ) : (
          activeSessionId && <SituationPanel sessionId={activeSessionId} />
        )}
      </div>
    </div>
  )
}

function SituationPanel({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const sessionStatus = useSessionStore(
    (state) => state.sessions.find((session) => session.id === sessionId)?.status,
  )
  const mode = useSessionStore((state) => state.modes[sessionId] ?? "planning")
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const { data: backgroundTasks } = useBackgroundTasks(sessionId)
  const { data: allSkills } = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(() => allSkills.map((skill) => skill.name), [allSkills])
  const onAnswer = useCallback(
    (message: string) => {
      getSocket().send(sessionId, message, mode)
    },
    [mode, sessionId],
  )

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(220px,42%)_minmax(0,58%)]">
      <SituationBrief tasks={backgroundTasks} />
      <div className="min-h-0 border-t border-[hsl(var(--border))]">
        {planMessages.length > 0 ? (
          <div className="h-full min-h-0 p-3">
            <div className="mb-2 flex items-center justify-between px-1">
              <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
                {mode === "planning" ? "技能探索" : "执行计划"}
              </div>
              <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
                {mode === "planning" ? "嵌入式规划视图" : "最新计划"}
              </div>
            </div>
            <div className="h-[calc(100%-1.75rem)]">
              <PlanVisualization
                messages={planMessages}
                allSkillNames={allSkillNames}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
                isStreaming={isStreaming}
              />
            </div>
          </div>
        ) : (
          <EmptyState
            icon={FileText}
            title="暂无规划内容"
            description="进入规划模式后，这里会显示技能探索和计划结构。"
          />
        )}
      </div>
    </div>
  )
}

function SituationBrief({ tasks }: { tasks: ReturnType<typeof useBackgroundTasks>["data"] }) {
  if (tasks.length === 0) {
    return (
      <EmptyState
        icon={Eye}
        title="暂无态势简报"
        description="后台任务启动后，这里会显示业务语义简报和最近事件。"
      />
    )
  }

  const cards = tasks

  return (
    <div className="min-h-0 overflow-y-auto p-3">
      <div className="mb-2 px-1 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
        态势简报
      </div>

      <div className="flex flex-col gap-2">
        {cards.map((task) => {
          const preview = [...(task.output_preview ?? [])].reverse().slice(0, 5)
          const title = task.description || task.id
          const tone =
            task.status === "failed"
              ? "bg-red-500"
              : task.status === "running"
                ? "bg-amber-400"
                : "bg-emerald-500"

          return (
            <div
              key={task.id}
              className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.72)] p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block h-1.5 w-1.5 rounded-full ${tone}`} />
                    <p className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                      {title}
                    </p>
                  </div>
                  <p className="mt-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                    {task.status === "running"
                      ? "执行中"
                      : task.status === "failed"
                        ? "异常"
                        : "已完成"}
                    {" · "}
                    {task.elapsed_seconds}s
                  </p>
                </div>
                <div
                  className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))]"
                  title={`${task.command}${task.exit_code != null ? `\nexit=${task.exit_code}` : ""}`}
                >
                  <Info size={12} />
                </div>
              </div>

              {preview.length > 0 ? (
                <div className="mt-3 flex flex-col gap-1.5">
                  {preview.map((line, index) => {
                    const highlighted = /error|warn|failed|alert|异常|告警/i.test(line)
                    return (
                      <div
                        key={`${task.id}-${index}-${line}`}
                        className={`rounded-md px-2.5 py-1.5 text-[11px] leading-5 ${
                          highlighted
                            ? "bg-amber-500/10 text-amber-200"
                            : "bg-black/30 text-[hsl(var(--muted-foreground))]"
                        }`}
                      >
                        {line}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="mt-3 text-[11px] text-[hsl(var(--muted-foreground))]">暂无最近事件</p>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof PanelRightOpen
  title: string
  description: string
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}
