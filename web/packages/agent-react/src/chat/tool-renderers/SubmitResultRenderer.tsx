import { CheckCircle2, CircleAlert } from "lucide-react"
import type { ToolRendererProps } from "./registry"
import { getResultText, isPlainObject, parseJsonValue } from "./shared"

function extractText(value: unknown, key: string): string | null {
  if (!isPlainObject(value)) return null
  const field = value[key]
  return typeof field === "string" && field.trim() ? field.trim() : null
}

function parsePayload(toolCall: ToolRendererProps["toolCall"]): {
  description: string | null
  result: string | null
  error: string | null
  status: string | null
} {
  const resultText = getResultText(toolCall.result)
  const parsedResult = parseJsonValue(resultText)
  const parsedArgs = parseJsonValue(toolCall.arguments)
  const source = isPlainObject(parsedResult) ? parsedResult : parsedArgs
  const description = extractText(source, "description")
  const result = extractText(source, "result") ?? (typeof resultText === "string" ? resultText.trim() : null)
  const error = extractText(source, "err_msg") ?? extractText(source, "error")
  const status = extractText(source, "status")
  return { description, result, error, status }
}

export function SubmitResultRenderer({ toolCall }: ToolRendererProps) {
  const { description, result, error, status } = parsePayload(toolCall)
  const isError = toolCall.status === "error" || Boolean(error)
  const Icon = isError ? CircleAlert : CheckCircle2

  return (
    <div className="overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/25 px-4 py-3">
        <div className={isError ? "text-[hsl(var(--swf-danger))]" : "text-[hsl(var(--swf-success))]"}>
          <Icon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-medium text-[hsl(var(--foreground))]">
            {description || (isError ? "任务执行失败" : "任务结果已提交")}
          </div>
          {description ? (
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
              {isError ? "任务执行失败" : "任务结果已提交"}
            </div>
          ) : null}
          {status ? (
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">状态：{status}</div>
          ) : null}
        </div>
      </div>
      <div className="space-y-3 px-4 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
        {result ? <p className="whitespace-pre-wrap">{result}</p> : null}
        {error ? (
          <div className="rounded-xl border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-sm text-[hsl(var(--swf-danger))]">
            <div className="mb-1 font-medium">错误信息</div>
            <div className="whitespace-pre-wrap">{error}</div>
          </div>
        ) : null}
        {!result && !error ? (
          <p className="text-[hsl(var(--muted-foreground))]">智能体已结束本轮任务。</p>
        ) : null}
      </div>
    </div>
  )
}
