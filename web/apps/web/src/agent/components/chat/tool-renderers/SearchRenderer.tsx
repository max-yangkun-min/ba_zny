import { ExternalLink, FileText, Folder, Globe2 } from "lucide-react"
import { cn } from "../../../lib/utils"
import { formatToolName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  extractErrorMessage,
  formatBytes,
  getResultText,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"

interface DirectoryItem {
  isDir: boolean
  name: string
  size: number | null
}

interface GrepMatch {
  line: string
  lineNumber: number | null
  path: string
}

interface SearchResultItem {
  description: string | null
  publishedDate: string | null
  title: string | null
  url: string | null
}

function toRecordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isPlainObject) : []
}

function parseDirectoryItems(result?: string | null): DirectoryItem[] {
  const value = parseJsonValue(result)

  if (!Array.isArray(value)) {
    return []
  }

  return value
    .map((item) => {
      if (typeof item === "string") {
        return {
          isDir: item.endsWith("/"),
          name: item,
          size: null,
        }
      }

      if (!isPlainObject(item)) {
        return null
      }

      return {
        isDir: item.is_dir === true,
        name: typeof item.name === "string" ? item.name : "未命名",
        size: typeof item.size === "number" ? item.size : null,
      }
    })
    .filter((item): item is DirectoryItem => Boolean(item))
}

function parseGrepResult(result?: string | null): {
  matches: GrepMatch[]
  searchPath: string | null
} {
  if (!result?.trim()) {
    return { matches: [], searchPath: null }
  }

  const [header, ...rest] = result.split("\n")
  const searchPath = header.startsWith("搜索路径:") ? header.replace("搜索路径:", "").trim() : null
  const matches = toRecordArray(parseJsonValue(rest.join("\n"))).map((item) => ({
    line: typeof item.line === "string" ? item.line : "",
    lineNumber: typeof item.line_number === "number" ? item.line_number : null,
    path: typeof item.path === "string" ? item.path : "未知路径",
  }))

  return { matches, searchPath }
}

function parseWebResults(result?: string | null): SearchResultItem[] {
  const value = parseJsonValue(result)
  // 没搜到结果时返回的是 { results: [], note } 对象，其余情况是结果数组。
  const items = isPlainObject(value) ? toRecordArray(value.results) : toRecordArray(value)
  return items.map((item) => ({
    // text 是当前字段；description 只为读旧会话保留，那时的结果没有正文片段。
    description:
      typeof item.text === "string"
        ? item.text
        : typeof item.description === "string"
          ? item.description
          : null,
    publishedDate: typeof item.published_date === "string" ? item.published_date : null,
    title: typeof item.title === "string" ? item.title : null,
    url: typeof item.url === "string" ? item.url : null,
  }))
}

function renderEmptyState(label: string) {
  return (
    <div className="rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-4 text-[11px] text-[hsl(var(--muted-foreground))]">
      {label}
    </div>
  )
}

export function SearchRenderer({ toolCall }: ToolRendererProps) {
  const normalizedName = formatToolName(toolCall.name)
  const argsValue = parseJsonValue(toolCall.arguments)
  const args = isPlainObject(argsValue) ? argsValue : null
  const resultStr = getResultText(toolCall.result)
  const errorMessage = extractErrorMessage(resultStr)

  if (errorMessage) {
    return (
      <div className="rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-[11px] text-[hsl(var(--swf-danger))]">
        {errorMessage}
      </div>
    )
  }

  if (normalizedName === "Ls" || normalizedName === "Glob") {
    const items = parseDirectoryItems(resultStr)
    const path = getStringValue(args, "path")

    return (
      <div className="space-y-3">
        {path ? (
          <div className="text-[11px] text-[hsl(var(--muted-foreground))]">目录：{path}</div>
        ) : null}
        {items.length > 0 ? (
          <div className="grid gap-2">
            {items.map((item) => (
              <div
                key={`${item.name}-${item.size}-${item.isDir}`}
                className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {item.isDir ? (
                    <Folder size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                  ) : (
                    <FileText size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                  )}
                  <span className="truncate font-mono text-[11px] text-[hsl(var(--foreground))]">
                    {item.name}
                  </span>
                </div>
                <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
                  {item.isDir ? "目录" : formatBytes(item.size) ?? "文件"}
                </span>
              </div>
            ))}
          </div>
        ) : (
          renderEmptyState("没有可展示的文件结果。")
        )}
      </div>
    )
  }

  if (normalizedName === "Grep") {
    const { matches, searchPath } = parseGrepResult(resultStr)
    const pattern = getStringValue(args, "pattern")

    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {pattern ? (
            <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 font-mono">
              {pattern}
            </span>
          ) : null}
          {searchPath ? <span>范围：{searchPath}</span> : null}
        </div>
        {matches.length > 0 ? (
          <div className="grid gap-2">
            {matches.map((match) => (
              <div
                key={`${match.path}-${match.lineNumber}-${match.line}`}
                className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-2"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="truncate font-mono text-[11px] text-[hsl(var(--foreground))]">
                    {match.path}
                  </span>
                  {match.lineNumber !== null ? (
                    <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
                      第 {match.lineNumber} 行
                    </span>
                  ) : null}
                </div>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap font-mono text-[11px] text-[hsl(var(--muted-foreground))]">
                  <code>{match.line}</code>
                </pre>
              </div>
            ))}
          </div>
        ) : (
          renderEmptyState("没有找到匹配结果。")
        )}
      </div>
    )
  }

  // WebFetch 返回的是网页正文纯文本，没有结构可拆，直接展示。
  if (normalizedName === "WebFetch") {
    const url = getStringValue(args, "url")
    const text = resultStr?.trim()

    return (
      <div className="space-y-3">
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          >
            <Globe2 size={12} className="shrink-0" />
            <span className="truncate">{url}</span>
            <ExternalLink size={11} className="shrink-0" />
          </a>
        ) : null}
        {text ? (
          <div className="max-h-80 overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-3">
            <p className="whitespace-pre-wrap text-[11px] leading-5 text-[hsl(var(--foreground))]">
              {text}
            </p>
          </div>
        ) : (
          renderEmptyState("这个网页没有可展示的正文。")
        )}
      </div>
    )
  }

  const results = parseWebResults(resultStr)
  const query = getStringValue(args, "query")

  return (
    <div className="space-y-3">
      {query ? (
        <div className="text-[11px] text-[hsl(var(--muted-foreground))]">查询：{query}</div>
      ) : null}

      {results.length > 0 ? (
        <div className="grid gap-2">
          {results.map((item, index) => (
            <a
              key={`${item.url ?? item.title ?? "result"}-${index}`}
              href={item.url ?? undefined}
              target="_blank"
              rel="noreferrer"
              className={cn(
                "rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-3 py-3 transition-colors",
                item.url && "hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--muted))]/35",
              )}
            >
              <div className="flex items-start gap-3">
                <Globe2 size={16} className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-3">
                    <span className="line-clamp-2 text-[11px] font-medium text-[hsl(var(--foreground))]">
                      {item.title ?? item.url ?? "未命名结果"}
                    </span>
                    {item.url ? (
                      <ExternalLink
                        size={12}
                        className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]"
                      />
                    ) : null}
                  </div>
                  {item.url ? (
                    <div className="mt-1 truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                      {item.url}
                    </div>
                  ) : null}
                  {item.publishedDate ? (
                    <div className="mt-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                      发布于 {item.publishedDate.slice(0, 10)}
                    </div>
                  ) : null}
                  {item.description ? (
                    <p className="mt-2 line-clamp-3 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
                      {item.description}
                    </p>
                  ) : null}
                </div>
              </div>
            </a>
          ))}
        </div>
      ) : (
        renderEmptyState("没有可展示的搜索结果。")
      )}
    </div>
  )
}
