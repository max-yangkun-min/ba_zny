import { type ReactNode, useMemo } from "react"
import { useBackgroundTasks } from "../../hooks/use-background-tasks"
import { useSkillStats } from "../../hooks/use-skill-stats"
import { useTokenPressure } from "../../hooks/use-token-pressure"
import { cn } from "../../lib/utils"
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

export function SkillStatusBar({ sessionId }: { sessionId: string }) {
  const { data: skillStats, error, loading } = useSkillStats(sessionId)
  const { data: tasks } = useBackgroundTasks(sessionId)
  const tokenPressure = useTokenPressure(sessionId)
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const runningTaskItems = tasks.filter((task) => task.status === "running")
  const runningTasks = runningTaskItems.length
  const statsReady = !loading && !error
  const skillStoreConnected = statsReady && skillStats.remote_connected
  const loadedSkillNames = skillStats.loaded_skill_names ?? []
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
  ]

  const tokenSummary = useMemo(() => {
    if (!tokenPressure) {
      return null
    }

    const hasWindow = tokenPressure.totalWindow != null
    return {
      detail: (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-400">输入 token</span>
            <span className="font-mono">{formatTokenNumber(tokenPressure.inputTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-400">输出 token</span>
            <span className="font-mono">{formatTokenNumber(tokenPressure.outputTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-slate-800 pt-1">
            <span className="text-slate-400">已用</span>
            <span className="font-mono">{formatTokenNumber(tokenPressure.usedTokens)}</span>
          </div>
          {hasWindow ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-slate-400">上下文窗口</span>
              <span className="font-mono">{formatCompactNumber(tokenPressure.totalWindow!)}</span>
            </div>
          ) : (
            <div className="pt-1 text-slate-500">
              未配置上下文窗口大小，可通过 CONTEXT_WINDOW 环境变量设置
            </div>
          )}
        </div>
      ),
      label: hasWindow
        ? `${formatTokensK(tokenPressure.usedTokens)} / ${formatTokensK(tokenPressure.totalWindow!)} 上下文`
        : `${formatTokensK(tokenPressure.usedTokens)} 上下文`,
      warn: tokenPressure.level === "high",
    }
  }, [tokenPressure])

  return (
    <div className="bg-[hsl(var(--background))] px-5 pt-2">
      <div className="mx-auto max-w-3xl">
        <div className="flex flex-wrap items-center gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
          {tokenPressure && tokenSummary ? (
            <div className="flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1">
              {tokenPressure.percentage != null ? (
                <ProgressCircle
                  percentage={tokenPressure.percentage}
                  level={tokenPressure.level}
                  detail={tokenSummary.detail}
                />
              ) : (
                <div className="group relative">
                  <span className="inline-block h-2 w-2 rounded-full bg-[hsl(var(--muted-foreground))]" />
                  <div className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-100 shadow-xl group-hover:block">
                    {tokenSummary.detail}
                  </div>
                </div>
              )}
              <span className="font-mono">{tokenSummary.label}</span>
              {tokenSummary.warn ? (
                <span className="rounded-full border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                  建议新建会话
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
                <div className="group relative">
                  <span className="cursor-help font-mono">{item.text}</span>
                  {statsReady && loadedSkillNames.length > 0 ? (
                    <HoverPanel title="已加载技能">
                      <div className="max-h-40 overflow-y-auto">
                        {loadedSkillNames.map((skillName) => (
                          <div
                            key={skillName}
                            className="flex items-start gap-2 py-1 leading-relaxed"
                          >
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-emerald-300 bg-transparent" />
                            <span className="break-words">{skillName}</span>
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
