import type { ReplaySpeed } from "@blade-hq/agent-client/internal"
import type { ReplaySettings, ReplayState, ReplayToolAction } from "@blade-hq/agent-client"
import { ChevronDown, ChevronUp, Play } from "lucide-react"
import { useState } from "react"
import { cn } from "../lib/utils"

const SPEED_OPTIONS: ReplaySpeed[] = [1, 2, 5]

export interface ReplayBarProps {
  /** 非回放会话传 false 时整条不渲染。 */
  isReplay: boolean
  speed: ReplaySpeed
  onSpeedChange: (speed: ReplaySpeed) => void
  onExit: () => void
  /** 传 useReplay().canControl。只读身份下仍然显示"在回放"，但操作按钮禁用。 */
  canControl?: boolean
  className?: string
  settings?: ReplayState
  onSettingsChange?: (settings: ReplaySettings) => void
  onHint?: (hint: string) => void
  onNext?: (hint: string) => void
  onToolAction?: (action: ReplayToolAction) => Promise<void>
}

/** 回放会话的顶部状态条：说明当前在回放、切换倍速、随时退出回放。 */
export function ReplayBar({
  isReplay,
  speed,
  onSpeedChange,
  onExit,
  canControl = true,
  className,
  settings,
  onSettingsChange,
  onHint,
  onNext,
  onToolAction,
}: ReplayBarProps) {
  const [expanded, setExpanded] = useState(true)
  const [respondingTo, setRespondingTo] = useState<string | null>(null)
  if (!isReplay) return null
  const hint = settings?.next_input_hint
  const failure = settings?.tool_failure

  return (
    <div
      part="replay-bar"
      className={cn(
        "blade-chat-replay-bar flex flex-wrap items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 text-[11px]",
        expanded ? "py-2" : "py-0.5",
        className,
      )}
    >
      {expanded ? (
        <>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[hsl(var(--foreground))]">
            <Play size={12} />
            回放模式
          </span>
          <span className="min-w-0 text-[hsl(var(--muted-foreground))]">
            {settings?.mode === "live_tools" ? "现场重跑工具" : settings?.mode === "sandbox_files_only" ? "只还原工作区文件" : "正在重现之前的对话"}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <div className="flex items-center gap-0.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-0.5">
              {SPEED_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => onSpeedChange(option)}
                  aria-pressed={speed === option}
                  disabled={!canControl}
                  className={cn(
                    "h-5 rounded px-1.5 font-medium transition-colors",
                    speed === option
                      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                      : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                    !canControl && "cursor-not-allowed opacity-50",
                  )}
                >
                  {option}x
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={onExit}
              disabled={!canControl}
              className={cn(
                "h-6 rounded-md border border-[hsl(var(--border))] px-2 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                !canControl && "cursor-not-allowed opacity-50 hover:bg-transparent",
              )}
            >
              退出回放
            </button>
          </div>
          {settings && onSettingsChange && (
            <div className="flex w-full flex-wrap items-center gap-3">
              {([
                ["hide_failed_tools", "隐藏失败工具"],
                ["show_input_hint", "提示下一句"],
                ["show_next_button", "显示下一步"],
              ] as const).map(([field, label]) => (
                <label key={field} className="inline-flex items-center gap-1">
                  <input type="checkbox" checked={settings[field] ?? false} disabled={!canControl}
                    onChange={(event) => onSettingsChange({ [field]: event.currentTarget.checked })} />
                  {label}
                </label>
              ))}
              <label className="inline-flex items-center gap-1">
                未命中
                <select value={settings.on_mismatch ?? "silent"} disabled={!canControl}
                  onChange={(event) => onSettingsChange({ on_mismatch: event.currentTarget.value === "ask" ? "ask" : "silent" })}>
                  <option value="silent">直接执行</option>
                  <option value="ask">先询问</option>
                </select>
              </label>
            </div>
          )}
        </>
      ) : null}
      {failure && (
        <div className="flex items-center gap-2">
          <output>工具暂停：{failure.tool}</output>
          {onToolAction && ([
            ["retry", "重试"],
            ["skip", "用录制结果继续"],
            ["stop", "终止"],
          ] as const).map(([choice, label]) => (
            <button key={choice} type="button" disabled={!canControl || respondingTo === failure.id}
              className="rounded border border-[hsl(var(--border))] px-1.5"
              onClick={() => {
                setRespondingTo(failure.id)
                void onToolAction({ id: failure.id, choice }).catch(() => setRespondingTo(null))
              }}>{label}</button>
          ))}
        </div>
      )}
      {!failure && hint && (
        <div className="flex min-w-0 items-center gap-2">
          {settings?.show_input_hint && (
            <button type="button" className="min-w-0 truncate" disabled={!canControl} title={hint}
              onClick={() => onHint?.(hint)}>下一句：{hint}</button>
          )}
          {settings?.show_next_button && (
            <button type="button" disabled={!canControl} onClick={() => onNext?.(hint)}>下一步</button>
          )}
        </div>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
          !expanded && "ml-auto",
        )}
      >
        {expanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        {expanded ? "收起回放控制" : "展开回放控制"}
      </button>
    </div>
  )
}
