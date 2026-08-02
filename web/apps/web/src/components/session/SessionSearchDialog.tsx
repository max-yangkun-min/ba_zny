import { cn } from "@/lib/utils"
import { sessionsApi, useAuthStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Loader2, MessageSquarePlus, MessagesSquare, Search, X } from "lucide-react"
import { useDeferredValue, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { HighlightedText } from "../home/HighlightedText"
import {
  filterSessionsBySelectedSolution,
  groupSessionsByTime,
} from "./session-list-utils"
import { formatRelativeTime, getSessionLabel, getSessionTimestamp } from "./session-utils"

const SEARCH_PAGE_SIZE = 50

interface SessionSearchDialogProps {
  open: boolean
  onClose: () => void
}

/** 全局搜索弹窗：搜索框 + 新建对话入口 + 按时间分组的会话结果。 */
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
    queryKey: ["sessions", "search-dialog", user?.id ?? "anonymous", trimmedQuery],
    queryFn: () =>
      sessionsApi.listSessionsPaginated({
        limit: SEARCH_PAGE_SIZE,
        offset: 0,
        template_id_prefix: "default",
        q: trimmedQuery || undefined,
      }),
    enabled: open && Boolean(user),
  })

  if (!open) return null

  const sessions = filterSessionsBySelectedSolution(data?.items ?? [], null)
  const groups = groupSessionsByTime(sessions, { includePinned: true, monthGroupOlder: true })
  const truncated = Boolean(trimmedQuery) && Boolean(data?.content_match_truncated)

  const goTo = (path: string) => {
    onClose()
    navigate(path)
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
        aria-label="搜索对话"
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
            placeholder="搜索对话…"
            aria-label="搜索对话"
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
            <MessageSquarePlus size={17} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            新建对话
          </button>

          {isPending ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-[hsl(var(--muted-foreground))]">
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              搜索中…
            </div>
          ) : isError ? (
            <div className="px-3 py-6 text-center text-[13px] text-[hsl(var(--muted-foreground))]">
              加载失败，请稍后重试
            </div>
          ) : sessions.length === 0 ? (
            <div className="px-3 py-6 text-center text-[13px] text-[hsl(var(--muted-foreground))]">
              {trimmedQuery ? "没有匹配的对话" : "暂无历史对话"}
            </div>
          ) : (
            <div className="mt-1 flex flex-col gap-3">
              {groups.map((group) => (
                <div key={group.key}>
                  <div className="px-3 pb-1 text-[12px] font-semibold text-[hsl(var(--muted-foreground))]">
                    {group.label}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {group.sessions.map((session) => (
                      <button
                        key={session.id}
                        type="button"
                        onClick={() => goTo(`/chat/${session.id}`)}
                        className="flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                      >
                        <MessagesSquare
                          size={16}
                          className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[14px] text-[hsl(var(--foreground))]">
                            <HighlightedText text={getSessionLabel(session)} query={trimmedQuery} />
                          </span>
                          {session.match?.snippet ? (
                            <span
                              className={cn(
                                "mt-0.5 line-clamp-1 break-all text-[12px] text-[hsl(var(--muted-foreground))]",
                              )}
                            >
                              <HighlightedText
                                text={session.match.snippet.text}
                                query={trimmedQuery}
                                highlightClassName="rounded-sm bg-yellow-200/70 px-0.5 text-[hsl(var(--foreground))] dark:bg-yellow-400/40"
                              />
                            </span>
                          ) : null}
                        </span>
                        <span className="shrink-0 pt-0.5 text-[12px] text-[hsl(var(--muted-foreground))]">
                          {formatRelativeTime(getSessionTimestamp(session))}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {truncated ? (
                <div className="px-3 pb-1 text-[12px] text-[hsl(var(--muted-foreground))]">
                  对话太多，已优先展示最近的匹配，可输入更具体的关键词缩小范围。
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
