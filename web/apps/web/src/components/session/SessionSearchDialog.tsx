import { sessionsApi, useAuthStore } from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import type {
  GlobalSearchFileResult,
  GlobalSearchResultItem,
} from "@blade-hq/agent-client/internal"
import { useQuery } from "@tanstack/react-query"
import { FileText, Loader2, MessageSquarePlus, MessagesSquare, Search, X } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { HighlightedText } from "../home/HighlightedText"
import { getSessionFileRoute, getSessionRoute } from "./session-list-utils"
import { formatRelativeTime, getSessionLabel, getSessionTimestamp } from "./session-utils"
import { getSessionTitleWithoutInternalId } from "./session-list-utils"

const SEARCH_PAGE_SIZE = 50

interface SessionSearchDialogProps {
  open: boolean
  onClose: () => void
}

export function SessionSearchDialog({ open, onClose }: SessionSearchDialogProps) {
  const user = useAuthStore((state) => state.user)
  const [, navigate] = useLocation()
  const [query, setQuery] = useState("")
  const [committedQuery, setCommittedQuery] = useState("")
  const isComposingRef = useRef(false)
  // Leaving the active key lets Query cancel its request when the last observer leaves.
  const trimmedQuery = open ? committedQuery.trim() : ""
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setQuery("")
    setCommittedQuery("")
    isComposingRef.current = false
    if (open) inputRef.current?.focus()
  }, [open])

  const { data, isPending, isFetching, isError } = useQuery({
    queryKey: ["global-search", user?.id ?? "anonymous", trimmedQuery],
    queryFn: ({ signal }) => sessionsApi.searchOwnedContent({ q: trimmedQuery, limit: SEARCH_PAGE_SIZE }, { signal }),
    enabled: open && Boolean(user) && Boolean(trimmedQuery),
    // Session and workspace changes can invalidate results while the dialog is closed.
    staleTime: 0,
  })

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
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="top-[12vh] flex max-h-[68vh] w-full max-w-[620px] translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl bg-popover p-0 shadow-[0_24px_60px_-24px_rgba(20,30,60,0.4)]"
      >
        <DialogTitle className="sr-only">搜索对话和文件</DialogTitle>
        <div className="flex shrink-0 items-center gap-3 border-b border-border px-5 py-4">
          <Search size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => {
              const nextValue = event.target.value
              const nativeComposing =
                "isComposing" in event.nativeEvent && Boolean(event.nativeEvent.isComposing)
              setQuery(nextValue)
              if (!isComposingRef.current && !nativeComposing) {
                setCommittedQuery(nextValue)
              }
            }}
            onCompositionStart={() => {
              isComposingRef.current = true
            }}
            onCompositionEnd={(event) => {
              isComposingRef.current = false
              const nextValue = event.currentTarget.value
              setQuery(nextValue)
              setCommittedQuery(nextValue)
            }}
            placeholder="搜索对话和文件"
            aria-label="搜索对话和文件"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground/60"
          />
          <button
            type="button"
            onClick={onClose}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            aria-label="关闭搜索"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="hover-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <button
            type="button"
            onClick={() => goTo("/chat")}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[14px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            <MessageSquarePlus size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            新建对话
          </button>

          {!trimmedQuery ? (
            <div className="px-3 py-6 text-center text-[13px] text-muted-foreground">
              输入关键词，搜索历史对话和工作区文件
            </div>
          ) : isPending || isFetching ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-muted-foreground">
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
              搜索中…
            </div>
          ) : isError ? (
            <div className="px-3 py-6 text-center text-[13px] text-muted-foreground">
              搜索失败，请稍后重试
            </div>
          ) : items.length === 0 ? (
            <div className="px-3 py-6 text-center text-[13px] text-muted-foreground">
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
                      className="flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-accent"
                    >
                      <MessagesSquare
                        size={16}
                        className="mt-0.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] text-foreground">
                          <HighlightedText text={getSessionTitleWithoutInternalId(item.session, getSessionLabel(item.session))} query={trimmedQuery} />
                        </span>
                        {item.snippet ? (
                          <span className="mt-0.5 block line-clamp-1 break-all text-[12px] text-muted-foreground">
                            <HighlightedText
                              text={item.snippet}
                              query={trimmedQuery}
                              highlightClassName="rounded-sm bg-[hsl(var(--swf-warning-soft))] px-0.5 text-foreground"
                            />
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 pt-0.5 text-[12px] text-muted-foreground">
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
                      className="flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-accent"
                    >
                      <FileText
                        size={16}
                        className="mt-0.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] text-foreground">
                          <HighlightedText text={item.name} query={trimmedQuery} />
                        </span>
                        <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                          <HighlightedText text={item.path} query={trimmedQuery} />
                        </span>
                      </span>
                    </button>
                  ))}
                </SearchResultGroup>
              ) : null}

              {data?.indexing ? (
                <div className="px-3 text-[12px] text-muted-foreground">
                  较早内容仍在整理，搜索结果可能不完整。
                </div>
              ) : null}
              {data?.truncated ? (
                <div className="px-3 text-[12px] text-muted-foreground">
                  结果较多，请输入更具体的关键词缩小范围。
                </div>
              ) : null}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function SearchResultGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="px-3 pb-1 text-[12px] font-semibold text-muted-foreground">{label}</div>
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  )
}
