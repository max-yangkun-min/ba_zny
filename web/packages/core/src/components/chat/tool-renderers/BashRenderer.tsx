import { cn } from "../../../lib/utils"
import { formatToolName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  extractErrorMessage,
  getBooleanValue,
  getNumberValue,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"

function MetaPill({ label }: { label: string }) {
  return (
    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] text-secondary-foreground">
      {label}
    </span>
  )
}

export function BashRenderer({ toolCall }: ToolRendererProps) {
  const argsValue = parseJsonValue(toolCall.arguments)
  const resultStr = typeof toolCall.result === "string" ? toolCall.result : null
  const resultValue = parseJsonValue(resultStr)
  const args = isPlainObject(argsValue) ? argsValue : null
  const result = isPlainObject(resultValue) ? resultValue : null
  const normalizedName = formatToolName(toolCall.name)

  const command = getStringValue(result, "command") ?? getStringValue(args, "command") ?? ""
  const description =
    getStringValue(args, "description") ?? getStringValue(result, "description") ?? ""
  const cwd = getStringValue(result, "cwd") ?? getStringValue(args, "cwd")
  const taskId = getStringValue(result, "task_id")
  const exitCode = getNumberValue(result, "exit_code")
  const timedOut = getBooleanValue(result, "timed_out")
  const truncated = getBooleanValue(result, "truncated")
  const cwdResetNote = getStringValue(result, "cwd_reset_note")
  const errorMessage =
    extractErrorMessage(toolCall.result) ??
    (toolCall.status === "error" ? resultStr?.trim() ?? null : null)
  const output =
    (typeof result?.output === "string" ? result.output : null) ??
    errorMessage ??
    (normalizedName === "BgBash" ? "" : null)
  const hasFailure =
    toolCall.status === "error" || timedOut || (exitCode !== null && exitCode !== 0)

  return (
    <div className="space-y-3">
      {(description || cwd) && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {description ? <span>{description}</span> : null}
          {cwd ? (
            <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 font-mono">
              {cwd}
            </span>
          ) : null}
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <div className="border-b border-border px-3 py-2 text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
          命令
        </div>
        <pre className="overflow-x-auto px-3 py-3 font-mono text-[11px] leading-5 text-foreground">
          <code>{`$ ${command || "（未提供命令）"}`}</code>
        </pre>
      </div>

      <div
        className={cn(
          "overflow-hidden rounded-lg border bg-muted/50",
          hasFailure ? "border-red-500/50" : "border-border",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">输出</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {taskId ? <MetaPill label={`任务 ${taskId}`} /> : null}
            {exitCode !== null ? <MetaPill label={`退出码 ${exitCode}`} /> : null}
            {timedOut ? <MetaPill label="已超时" /> : null}
            {truncated ? <MetaPill label="输出已截断" /> : null}
            {normalizedName === "BgBash" && !taskId ? <MetaPill label="后台任务" /> : null}
          </div>
        </div>
        <pre className="max-h-[280px] overflow-auto px-3 py-3 font-mono text-[11px] leading-5 text-foreground">
          <code className="whitespace-pre-wrap break-words">
            {output?.trim()
              ? output
              : normalizedName === "BgBash"
                ? "任务已进入后台执行，输出会在后台任务面板中继续更新。"
                : "命令未返回输出。"}
          </code>
        </pre>
      </div>

      {cwdResetNote ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {cwdResetNote}
        </div>
      ) : null}
    </div>
  )
}
