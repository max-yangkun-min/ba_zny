import { CheckCircle2, CircleAlert } from "lucide-react"
import type { ToolRendererProps } from "./registry"
import { getResultText, isPlainObject, parseJsonValue } from "./shared"
import { MarkdownContent } from "../markdown/MarkdownContent"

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
  // Native submit_result acknowledges with {status:"submitted"}; the submitted
  // report remains in the arguments, independently of that acknowledgement.
  const description = extractText(parsedArgs, "description") ?? extractText(parsedResult, "description")
  const result = extractText(parsedArgs, "result") ?? extractText(parsedResult, "result")
    ?? (!isPlainObject(parsedResult) ? resultText?.trim() ?? null : null)
  const error = extractText(parsedArgs, "err_msg") ?? extractText(parsedResult, "err_msg") ?? extractText(parsedResult, "error")
  const rawStatus = extractText(parsedResult, "status")
  const status = rawStatus === "submitted" ? null : rawStatus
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
            {description || (isError ? "任务未完成" : "任务结果已提交")}
          </div>
          {description ? (
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
              {isError ? "任务未完成" : "任务结果已提交"}
            </div>
          ) : null}
          {status ? (
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">状态：{status}</div>
          ) : null}
        </div>
      </div>
      <div className="space-y-3 px-4 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
        {result ? <MarkdownContent mode="static">{result}</MarkdownContent> : null}
        {error ? (
          <div className="rounded-xl border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-sm text-[hsl(var(--swf-danger))]">
            <div className="mb-1 font-medium">未完成原因</div>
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
