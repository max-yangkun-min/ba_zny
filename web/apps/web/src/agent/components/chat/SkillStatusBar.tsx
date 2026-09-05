import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { type ReactNode, useMemo } from "react"
import { listSessionPlugins, listSessionSkills, setSessionPluginActivation } from "../../api/skills"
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
      dotClass: "bg-[hsl(var(--swf-success))]",
      label: "连接正常",
      toneClass:
        "border-[hsl(var(--swf-success)/0.2)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-[hsl(var(--swf-warning))] animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      toneClass:
        "border-[hsl(var(--swf-warning)/0.2)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  }

  return {
    dotClass: "bg-[hsl(var(--swf-danger))]",
    label: hasEverConnected ? "连接断开" : "尚未连接",
    toneClass: "border-[hsl(var(--swf-danger)/0.2)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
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
    <div className="absolute bottom-full left-0 z-40 hidden w-80 max-w-[min(22rem,calc(100vw-2rem))] pb-2 group-hover/skill:block group-focus-within/skill:block">
      <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-3 py-2 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]">
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--muted-foreground))]">
          {title}
        </div>
        {children}
      </div>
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
  const queryClient = useQueryClient()
  const { data: sessionPlugins } = useQuery({
    queryKey: ["session-plugins", sessionId],
    queryFn: ({ signal }) => listSessionPlugins(sessionId, { signal }),
    enabled: Boolean(sessionId),
    // 对账在后台完成；轮询 sync_version 让首次打开面板也能看到新安装插件。
    refetchInterval: (query) => (query.state.data?.sync_pending ? 2000 : false),
  })
  const pluginMutation = useMutation({
    mutationFn: ({ name, active }: { name: string; active: boolean }) =>
      setSessionPluginActivation(sessionId, name, active),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["session-plugins", sessionId] })
      void queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] })
      void queryClient.invalidateQueries({ queryKey: ["skill-stats", sessionId] })
    },
  })
  const {
    data: contextStats,
    loading: contextStatsLoading,
    error: contextStatsError,
  } = useContextStats(sessionId)
  const tokenPressure = useTokenPressure(sessionId)
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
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
      key: "loaded",
      dotClass: statsReady ? "bg-[hsl(var(--swf-success))]" : "bg-[hsl(var(--muted-foreground))]",
      text: statsReady ? `已加载 ${skillStats.loaded_skill_count} 个技能` : "技能状态不可用",
    },
    {
      key: "total",
      dotClass: skillStoreConnected ? "bg-[hsl(var(--swf-success))]" : "bg-[hsl(var(--muted-foreground))]",
      text: skillStoreConnected
        ? `已安装 ${skillStats.installed_skill_count} 个技能`
        : "尚未登录技能商店",
    },
  ].filter((item) => item.key !== "total" || skillStats.remote_configured)

  const tokenSummary = useMemo(() => {
    if (contextStatsLoading || contextStatsError || !contextStats) {
      return {
        detail: <div className="pt-1 text-[hsl(var(--muted-foreground))]">上下文统计不可用</div>,
        label: "上下文统计不可用",
        warn: false,
      }
    }
    return {
      detail: (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3 border-t border-[hsl(var(--border))] pt-1">
            <span className="text-[hsl(var(--muted-foreground))]">会话消息估算</span>
            <span className="font-mono">{formatTokenNumber(contextStats.tokens_used)}</span>
          </div>
          {contextStats.context_window > 0 ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[hsl(var(--muted-foreground))]">上下文窗口</span>
              <span className="font-mono">{formatCompactNumber(contextStats.context_window)}</span>
            </div>
          ) : (
            <div className="pt-1 text-[hsl(var(--muted-foreground))]">
              未配置上下文窗口大小，可通过 CONTEXT_WINDOW 环境变量设置
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="text-[hsl(var(--muted-foreground))]">整理阈值</span>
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
          ? `${formatTokensK(contextStats.tokens_used)} / ${formatTokensK(contextStats.context_window)} 会话消息估算`
          : `${formatTokensK(contextStats.tokens_used)} 会话消息估算`,
      warn: tokenPressure.level === "critical",
    }
  }, [contextStats, contextStatsError, contextStatsLoading, tokenPressure.level])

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
                <span className="rounded-full border border-[hsl(var(--swf-danger)/0.25)] bg-[hsl(var(--swf-danger-soft))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--swf-danger))]">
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
              {item.key === "loaded" ? (
                <div className="group/skill relative flex items-center gap-1.5">
                  <span className="font-mono">{item.text}</span>
                  {onResync ? (
                    <button
                      type="button"
                      onClick={onResync}
                      disabled={isResyncing}
                      aria-label="同步技能"
                      className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw size={12} className={isResyncing ? "animate-spin" : ""} />
                    </button>
                  ) : null}
                  {((statsReady && sessionSkills.length > 0) || (sessionPlugins && sessionPlugins.plugins.length > 0)) ? (
                    <HoverPanel title="已加载技能与会话插件">
                      {sessionSkills.length > 0 ? <div className="max-h-40 overflow-y-auto">
                        {sessionSkills.map((skill) => (
                          <div key={skill.skill_id} className="flex items-start gap-2 py-1 leading-relaxed">
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-[hsl(var(--swf-success))] bg-transparent" />
                            <span className="break-words">{skillDisplayName(skill)}</span>
                          </div>
                        ))}
                      </div> : null}
                      {sessionPlugins && sessionPlugins.plugins.length > 0 ? (
                        <div className="mt-2 space-y-1 border-t border-[hsl(var(--border))] pt-1">
                        {sessionPlugins.plugins.map((plugin) => {
                          const unavailable = plugin.status === "invalid" || plugin.status === "error" || plugin.status === "missing"
                          return (
                            <label key={plugin.name} className="flex items-center justify-between gap-2 py-1">
                              <span className="min-w-0 truncate">{plugin.name}</span>
                              <input
                                type="checkbox"
                                checked={plugin.active}
                                disabled={(unavailable && plugin.active) || pluginMutation.isPending}
                                onChange={(event) => pluginMutation.mutate({ name: plugin.name, active: event.target.checked })}
                                aria-label={`${plugin.name} 会话激活`}
                              />
                            </label>
                          )
                        })}
                        </div>
                      ) : null}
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
