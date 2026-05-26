import { useQuery } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { type ReactNode, useMemo } from "react"
import { listSessionSkills } from "../../api/skills"
import { useBackgroundTasks } from "../../hooks/use-background-tasks"
import { useContextStats } from "../../hooks/use-context-stats"
import { useSkillStats } from "../../hooks/use-skill-stats"
import { useTokenPressure } from "../../hooks/use-token-pressure"
import { cn } from "../../lib/utils"
import { skillDisplayName } from "../../schemas/skill"
import { useConnectionStore } from "../../stores/connection-store"
import { ProgressCircle } from "./ProgressCircle"

const COMPACT_NUMBER_FORMATTER = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
})

const TOKEN_NUMBER_FORMATTER = new Intl.NumberFormat("zh-CN")

function formatCompactNumber(value: number) {
  return COMPACT_NUMBER_FORMATTER.format(value)
}

function formatTokensK(value: number) {
  const k = value / 1000
  return k < 10 ? `${k.toFixed(1)}k` : `${Math.round(k)}k`
}

function formatTokenNumber(value: number | null) {
  if (value == null) {
    return "暂无明细"
  }

  return TOKEN_NUMBER_FORMATTER.format(value)
}

function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-emerald-400",
      label: "连接正常",
      toneClass:
        "border-emerald-500/20 bg-emerald-500/8 text-emerald-100",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-amber-400 animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      toneClass:
        "border-amber-500/20 bg-amber-500/8 text-amber-100",
    }
  }

  return {
    dotClass: "bg-rose-400",
    label: hasEverConnected ? "连接断开" : "尚未连接",
    toneClass: "border-rose-500/20 bg-rose-500/8 text-rose-100",
  }
}

function HoverPanel({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <div className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-100 shadow-xl group-hover:block">
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">
        {title}
      </div>
      {children}
    </div>
  )
}

export function SkillStatusBar({
  sessionId,
  onResync,
  isResyncing = false,
  vertical = false,
  className,
  innerClassName,
}: {
  sessionId: string
  onResync?: () => void
  isResyncing?: boolean
  vertical?: boolean
  className?: string
  innerClassName?: string
}) {
  const { data: skillStats, error, loading } = useSkillStats(sessionId)
  const { data: sessionSkills = [] } = useQuery({
    queryKey: ["session-skills", sessionId],
    queryFn: ({ signal }) => listSessionSkills(sessionId, { signal }),
    enabled: Boolean(sessionId),
  })
  const { data: contextStats } = useContextStats(sessionId)
  const { data: tasks } = useBackgroundTasks(sessionId)
  const tokenPressure = useTokenPressure(sessionId)
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const runningTaskItems = tasks.filter((task) => task.status === "running")
  const runningTasks = runningTaskItems.length
  const statsReady = !loading && !error
  const skillStoreConnected = statsReady && skillStats.remote_connected
  const connectionMeta = useMemo(
    () =>
      getConnectionMeta(
        connectionStatus,
        reconnectAttempt,
        hasEverConnected,
      ),
    [connectionStatus, reconnectAttempt, hasEverConnected],
  )

  const items = [
    {
      key: "bg",
      dotClass: runningTasks > 0 ? "bg-amber-400" : "bg-[hsl(var(--muted-foreground))]",
      text: `后台任务 ${runningTasks}`,
    },
    {
      key: "loaded",
      dotClass: statsReady ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]",
      text: statsReady ? `已加载 ${skillStats.loaded_skill_count} 个技能` : "技能状态不可用",
    },
    {
      key: "total",
      dotClass: skillStoreConnected ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]",
      text: skillStoreConnected
        ? `已安装 ${skillStats.installed_skill_count} 个技能`
        : "尚未登录技能商店",
    },
  ].filter((item) => item.key !== "total" || skillStats.remote_configured)

  const tokenSummary = useMemo(() => {
    return {
      detail: (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3 border-t border-slate-800 pt-1">
            <span className="text-slate-400">已用</span>
            <span className="font-mono">{formatTokenNumber(contextStats.tokens_used)}</span>
          </div>
          {contextStats.context_window > 0 ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-slate-400">上下文窗口</span>
              <span className="font-mono">{formatCompactNumber(contextStats.context_window)}</span>
            </div>
          ) : (
            <div className="pt-1 text-slate-500">
              未配置上下文窗口大小，可通过 CONTEXT_WINDOW 环境变量设置
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-400">整理阈值</span>
            <span className="font-mono">
              {contextStats.compaction_ratio > 0
                ? `${Math.round(contextStats.compaction_ratio * 100)}%`
                : "已禁用"}
            </span>
          </div>
        </div>
      ),
      label:
        contextStats.context_window > 0
          ? `${formatTokensK(contextStats.tokens_used)} / ${formatTokensK(contextStats.context_window)} 上下文`
          : `${formatTokensK(contextStats.tokens_used)} 上下文`,
      warn: tokenPressure.level === "critical",
    }
  }, [contextStats.compaction_ratio, contextStats.context_window, contextStats.tokens_used, tokenPressure.level])

  const containerClass = vertical
    ? "text-[11px] text-[hsl(var(--muted-foreground))]"
    : "bg-[hsl(var(--background))] px-5 pt-2"
  const innerClass = vertical ? "" : "mx-auto max-w-3xl"
  const listClass = vertical
    ? "flex flex-col items-stretch gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]"
    : "flex flex-wrap items-center gap-2 text-[10px] text-[hsl(var(--muted-foreground))]"

  return (
    <div className={cn(containerClass, className)}>
      <div className={cn(innerClass, innerClassName)}>
        <div className={listClass}>
          {tokenSummary ? (
            <div className="flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1">
              <ProgressCircle
                percentage={tokenPressure.ratio * 100}
                level={tokenPressure.level}
                detail={tokenSummary.detail}
              />
              <span className="font-mono">{tokenSummary.label}</span>
              {tokenSummary.warn ? (
                <span className="rounded-full border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                  建议整理对话
                </span>
              ) : null}
            </div>
          ) : null}
          {connectionStatus !== "connected" ? (
            <div
              className={cn(
                "flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono",
                connectionMeta.toneClass,
              )}
            >
              <span className={cn("inline-block h-1.5 w-1.5 rounded-full", connectionMeta.dotClass)} />
              <span>{connectionMeta.label}</span>
            </div>
          ) : null}
          {items.map((item, index) => (
            <div
              key={item.key}
              className="flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1"
            >
              {index > 0 && !tokenPressure && (
                <span className="hidden text-[hsl(var(--border))]">·</span>
              )}
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${item.dotClass}`} />
              {item.key === "bg" ? (
                <div className="group relative">
                  <span className="cursor-help font-mono">{item.text}</span>
                  {runningTaskItems.length > 0 ? (
                    <HoverPanel title="运行中任务">
                      <div className="max-h-40 overflow-y-auto">
                        {runningTaskItems.map((task) => (
                          <div key={task.id} className="flex items-start gap-2 py-1 leading-relaxed">
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-amber-300 bg-transparent" />
                            <div className="min-w-0">
                              <div className="font-medium">{task.id}</div>
                              <div className="break-words text-slate-300/85">
                                {task.description || task.command}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </HoverPanel>
                  ) : null}
                </div>
              ) : item.key === "loaded" ? (
                <div className="group relative flex items-center gap-1.5">
                  <span className="cursor-help font-mono">{item.text}</span>
                  {onResync ? (
                    <button
                      type="button"
                      onClick={onResync}
                      disabled={isResyncing}
                      aria-label="同步技能"
                      className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw size={11} className={isResyncing ? "animate-spin" : ""} />
                    </button>
                  ) : null}
                  {statsReady && sessionSkills.length > 0 ? (
                    <HoverPanel title="已加载技能">
                      <div className="max-h-40 overflow-y-auto">
                        {sessionSkills.map((skill) => (
                          <div
                            key={skill.skill_id}
                            className="flex items-start gap-2 py-1 leading-relaxed"
                          >
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-emerald-300 bg-transparent" />
                            <span className="break-words">{skillDisplayName(skill)}</span>
                          </div>
                        ))}
                      </div>
                    </HoverPanel>
                  ) : null}
                </div>
              ) : (
                <span className="font-mono">{item.text}</span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
