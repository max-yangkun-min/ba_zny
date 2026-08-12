import { sessionsApi, useAuthStore } from "@/agent"
import type {
  GlobalSearchFileResult,
  GlobalSearchResultItem,
} from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"
import { FileText, Loader2, MessageSquarePlus, MessagesSquare, Search, X } from "lucide-react"
import { type ReactNode, useDeferredValue, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { HighlightedText } from "../home/HighlightedText"
import { getSessionFileRoute, getSessionRoute } from "./session-list-utils"
import { formatRelativeTime, getSessionLabel, getSessionTimestamp } from "./session-utils"

const SEARCH_PAGE_SIZE = 50

interface SessionSearchDialogProps {
  open: boolean
  onClose: () => void
}

/** 全局搜索弹窗：搜索对话标题、可见对话内容和工作区文件名。 */
export function SessionSearchDialog({ open, onClose }: SessionSearchDialogProps) {
  const user = useAuthStore((state) => state.user)
  const [, navigate] = useLocation()
  const [query, setQuery] = useState("")
  const deferredQuery = useDeferredValue(query)
  const trimmedQuery = deferredQuery.trim()
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery("")
    inputRef.current?.focus()
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", closeOnEscape)
    return () => window.removeEventListener("keydown", closeOnEscape)
  }, [open, onClose])

  const { data, isPending, isError } = useQuery({
    queryKey: ["global-search", user?.id ?? "anonymous", trimmedQuery],
    queryFn: () => sessionsApi.searchOwnedContent({ q: trimmedQuery, limit: SEARCH_PAGE_SIZE }),
    enabled: open && Boolean(user) && Boolean(trimmedQuery),
  })

  if (!open) return null

  const items = data?.items ?? []
  const conversations = items.filter(
    (item): item is Extract<GlobalSearchResultItem, { type: "conversation" }> =>
      item.type === "conversation",
  )
  const files = items.filter(
    (item): item is GlobalSearchFileResult => item.type === "file",
  )

  const goTo = (path: string) => {
    onClose()
    navigate(path)
  }

  const openFile = (item: GlobalSearchFileResult) => {
    goTo(getSessionFileRoute(item.session, item.path, item.name))
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: 遮罩层点击关闭，Escape 由全局监听处理
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/5 px-4 pt-[12vh]"
      onClick={onClose}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 阻止面板内点击冒泡到遮罩 */}
      {/* biome-ignore lint/a11y/useSemanticElements: 原生 <dialog> 的 open/backdrop 语义与受控浮层冲突，沿用项目内 div 弹层模式 */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索对话和文件"
        className="flex max-h-[68vh] w-full max-w-[620px] flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-[0_24px_60px_-24px_rgba(20,30,60,0.4)]"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-5 py-4">
          <Search size={18} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索对话和文件"
            aria-label="搜索对话和文件"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[15px] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.6)]"
          />
          <button
            type="button"
            onClick={onClose}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            aria-label="关闭搜索"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="hover-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <button
            type="button"
            onClick={() => goTo("/chat")}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[14px] font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <MessageSquarePlus size={18} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            新建对话
          </button>

          {!trimmedQuery ? (
            <div className="px-3 py-6 text-center text-[13px] text-[hsl(var(--muted-foreground))]">
              输入关键词，搜索历史对话和工作区文件
            </div>
          ) : isPending ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-[hsl(var(--muted-foreground))]">
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
              搜索中…
            </div>
          ) : isError ? (
            <div className="px-3 py-6 text-center text-[13px] text-[hsl(var(--muted-foreground))]">
              搜索失败，请稍后重试
            </div>
          ) : items.length === 0 ? (
            <div className="px-3 py-6 text-center text-[13px] text-[hsl(var(--muted-foreground))]">
              <p>没有匹配的对话或文件</p>
              {data?.indexing ? (
                <p className="mt-2 text-[12px]">较早内容仍在整理，搜索结果可能不完整。</p>
              ) : null}
            </div>
          ) : (
            <div className="mt-1 flex flex-col gap-4">
              {conversations.length > 0 ? (
                <SearchResultGroup label="对话">
                  {conversations.map((item) => (
                    <button
                      key={`conversation:${item.session.id}`}
                      type="button"
                      onClick={() => goTo(getSessionRoute(item.session))}
                      className="flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <MessagesSquare
                        size={16}
                        className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] text-[hsl(var(--foreground))]">
                          <HighlightedText text={getSessionLabel(item.session)} query={trimmedQuery} />
                        </span>
                        {item.snippet ? (
                          <span className="mt-0.5 block line-clamp-1 break-all text-[12px] text-[hsl(var(--muted-foreground))]">
                            <HighlightedText
                              text={item.snippet}
                              query={trimmedQuery}
                              highlightClassName="rounded-sm bg-[hsl(var(--swf-warning-soft))] px-0.5 text-[hsl(var(--foreground))]"
                            />
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 pt-0.5 text-[12px] text-[hsl(var(--muted-foreground))]">
                        {formatRelativeTime(getSessionTimestamp(item.session))}
                      </span>
                    </button>
                  ))}
                </SearchResultGroup>
              ) : null}

              {files.length > 0 ? (
                <SearchResultGroup label="文件">
                  {files.map((item) => (
                    <button
                      key={`file:${item.session.id}:${item.path}`}
                      type="button"
                      onClick={() => openFile(item)}
                      className="flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <FileText
                        size={16}
                        className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] text-[hsl(var(--foreground))]">
                          <HighlightedText text={item.name} query={trimmedQuery} />
                        </span>
                        <span className="mt-0.5 block truncate text-[12px] text-[hsl(var(--muted-foreground))]">
                          <HighlightedText text={item.path} query={trimmedQuery} />
                        </span>
                      </span>
                    </button>
                  ))}
                </SearchResultGroup>
              ) : null}

              {data?.indexing ? (
                <div className="px-3 text-[12px] text-[hsl(var(--muted-foreground))]">
                  较早内容仍在整理，搜索结果可能不完整。
                </div>
              ) : null}
              {data?.truncated ? (
                <div className="px-3 text-[12px] text-[hsl(var(--muted-foreground))]">
                  结果较多，请输入更具体的关键词缩小范围。
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function SearchResultGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="px-3 pb-1 text-[12px] font-semibold text-[hsl(var(--muted-foreground))]">{label}</div>
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  )
}
