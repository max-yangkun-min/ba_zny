import { BookOpen, ExternalLink } from "lucide-react"
import { cn } from "../../../lib/utils"
import type { ToolRendererProps } from "./registry"
import { parseKbSearchResult } from "./kb-search-result"
import { extractErrorMessage, getResultText, getStringValue, isPlainObject, parseJsonValue } from "./shared"

export function KbSearchRenderer({ toolCall }: ToolRendererProps) {
  const resultStr = getResultText(toolCall.result)
  const errorMessage = extractErrorMessage(resultStr)
  if (errorMessage) {
    return (
      <div className="rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-[11px] text-[hsl(var(--swf-danger))]">
        {errorMessage}
      </div>
    )
  }

  const argsValue = parseJsonValue(toolCall.arguments)
  const args = isPlainObject(argsValue) ? argsValue : null
  const parsed = parseKbSearchResult(toolCall.result)
  const query = parsed?.query ?? getStringValue(args, "query")

  return (
    <div className="space-y-3">
      {query ? (
        <div className="text-[11px] text-[hsl(var(--muted-foreground))]">检索：{query}</div>
      ) : null}
      {parsed && parsed.hits.length > 0 ? (
        <div className="grid gap-2">
          {parsed.hits.map((hit) => (
            <div
              key={`${hit.n}-${hit.path}-${hit.page ?? ""}`}
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-2"
            >
              <div className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0 rounded bg-[hsl(var(--muted))] px-1.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                  [{hit.n}]
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start gap-2">
                    <BookOpen size={13} className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
                    {hit.previewUrl ? (
                      <a
                        href={hit.previewUrl}
                        target="_blank"
                        rel="noreferrer"
                        className={cn(
                          "inline-flex min-w-0 items-center gap-1 text-[11px] font-medium",
                          "text-[hsl(var(--swf-link-text))] hover:underline",
                        )}
                        title="在新标签页打开原文"
                      >
                        <span className="truncate">{hit.title}</span>
                        <ExternalLink size={11} className="shrink-0" />
                      </a>
                    ) : (
                      <span className="truncate text-[11px] font-medium text-[hsl(var(--foreground))]">
                        {hit.title}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                    {hit.kbName ? <span>《{hit.kbName}》</span> : null}
                    {hit.page !== null ? <span>第 {hit.page} 页</span> : null}
                    {hit.heading ? <span className="truncate">{hit.heading}</span> : null}
                  </div>
                  {hit.text ? (
                    <p className="mt-1.5 line-clamp-4 whitespace-pre-wrap text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
                      {hit.text}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-4 text-[11px] text-[hsl(var(--muted-foreground))]">
          {parsed?.summary ?? "知识库里没有找到相关内容。"}
        </div>
      )}
    </div>
  )
}
