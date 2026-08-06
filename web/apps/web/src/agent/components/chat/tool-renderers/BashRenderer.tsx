import { cn } from "../../../lib/utils"
import { formatToolName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  extractErrorMessage,
  getBooleanValue,
  getNumberValue,
  getResultText,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"

function pickOutputField(data: Record<string, unknown> | null): string | null {
  if (!data) return null
  for (const key of ["output", "stdout", "stderr"] as const) {
    const value = data[key]
    if (typeof value === "string") return value
  }
  return null
}

function MetaPill({ label }: { label: string }) {
  return (
    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] text-secondary-foreground">
      {label}
    </span>
  )
}

export function BashRenderer({ toolCall }: ToolRendererProps) {
  const argsValue = parseJsonValue(toolCall.arguments)
  const rawText = getResultText(toolCall.result)
  const resultStr =
    typeof rawText === "string" && rawText.trim().length > 0 ? rawText : null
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
  const structuredOutput = pickOutputField(result)
  const rawFallbackOutput =
    result === null && typeof resultStr === "string" && resultStr.trim().length > 0
      ? resultStr
      : null
  const output =
    structuredOutput !== null
      ? structuredOutput
      : errorMessage ?? rawFallbackOutput ?? (normalizedName === "BgBash" ? "" : null)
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
          hasFailure ? "border-[hsl(var(--swf-danger)/0.5)]" : "border-border",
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
            {output !== null && output.trim().length > 0
              ? output
              : normalizedName === "BgBash"
                ? "任务已进入后台执行，输出会在后台任务面板中继续更新。"
                : output !== null && output.trim().length === 0 && hasFailure
                  ? "命令已结束，但未捕获到终端输出（请查看退出码）。"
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
