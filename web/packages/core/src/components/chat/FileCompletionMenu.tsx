import type { SuggestionProps } from "@tiptap/suggestion"
import { ChevronLeft, ChevronRight, File, Folder, Loader2 } from "lucide-react"
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import * as sessionsApi from "../../api/sessions"
import { useSessionStore } from "../../stores/session-store"
import type { FileSuggestionItem } from "./extensions/file-mention"

const ROOT_DIR = "."

type FileEntry = sessionsApi.FileEntry

export interface FileCompletionMenuProps
  extends Omit<SuggestionProps<FileSuggestionItem, FileSuggestionItem>, "command"> {
  command: (props: FileSuggestionItem) => void
  onExit?: () => void
  sessionId?: string | null
}

export interface FileCompletionMenuRef {
  onKeyDown: (event: KeyboardEvent) => boolean
}

interface ParsedQuery {
  dirPath: string
  filterQuery: string
}

interface Breadcrumb {
  label: string
  path: string
}

function isVisibleEntry(entry: FileEntry) {
  return !entry.name.startsWith(".")
}

function fuzzyMatch(value: string, query: string) {
  if (!query) return true

  const target = value.toLowerCase()
  const source = query.toLowerCase()

  if (target.includes(source)) return true

  let cursor = 0
  for (const char of source) {
    cursor = target.indexOf(char, cursor)
    if (cursor === -1) return false
    cursor += 1
  }

  return true
}

function getEntryScore(entry: FileEntry, query: string) {
  if (!query) return 0

  const q = query.toLowerCase()
  const name = entry.name.toLowerCase()
  const path = entry.path.toLowerCase()

  if (name === q) return 5
  if (name.startsWith(q)) return 4
  if (path.startsWith(q)) return 3
  if (name.includes(q)) return 2
  if (path.includes(q)) return 1
  return 0
}

function filterEntries(entries: FileEntry[], query: string) {
  return entries
    .filter((entry) => isVisibleEntry(entry) && fuzzyMatch(`${entry.name} ${entry.path}`, query))
    .sort((a, b) => {
      if (a.is_dir !== b.is_dir) {
        return a.is_dir ? -1 : 1
      }

      const scoreDiff = getEntryScore(b, query) - getEntryScore(a, query)
      if (scoreDiff !== 0) {
        return scoreDiff
      }

      return a.name.localeCompare(b.name)
    })
}

function hasHiddenSegment(segments: string[]) {
  return segments.some((s) => s.startsWith("."))
}

function parseSuggestionQuery(query: string): ParsedQuery {
  const normalized = query.replace(/^\/+/, "")

  if (!normalized) {
    return { dirPath: ROOT_DIR, filterQuery: "" }
  }

  if (normalized.endsWith("/")) {
    const dirPath = normalized.slice(0, -1)
    const segments = dirPath.split("/").filter(Boolean)
    if (hasHiddenSegment(segments)) {
      return { dirPath: ROOT_DIR, filterQuery: "" }
    }
    return { dirPath: dirPath || ROOT_DIR, filterQuery: "" }
  }

  const segments = normalized.split("/").filter(Boolean)
  if (segments.length <= 1) {
    return { dirPath: ROOT_DIR, filterQuery: normalized }
  }

  const dirSegments = segments.slice(0, -1)
  if (hasHiddenSegment(dirSegments)) {
    return { dirPath: ROOT_DIR, filterQuery: "" }
  }

  return {
    dirPath: dirSegments.join("/"),
    filterQuery: segments.at(-1) ?? "",
  }
}

function getParentDir(dirPath: string) {
  if (dirPath === ROOT_DIR) return ROOT_DIR
  const parts = dirPath.split("/").filter(Boolean)
  if (parts.length <= 1) return ROOT_DIR
  return parts.slice(0, -1).join("/")
}

function buildBreadcrumbs(dirPath: string): Breadcrumb[] {
  const breadcrumbs: Breadcrumb[] = [{ label: "workspace", path: ROOT_DIR }]
  if (dirPath === ROOT_DIR) return breadcrumbs

  let currentPath = ""
  for (const segment of dirPath.split("/").filter(Boolean)) {
    currentPath = currentPath ? `${currentPath}/${segment}` : segment
    breadcrumbs.push({ label: segment, path: currentPath })
  }

  return breadcrumbs
}

async function listDirectory(sessionId: string, dirPath: string) {
  const entries = await sessionsApi.listDir(sessionId, dirPath)
  return entries.filter(isVisibleEntry)
}

export async function getFileSuggestionItems(sessionId: string | null, query: string) {
  if (!sessionId) return []

  const { dirPath, filterQuery } = parseSuggestionQuery(query)
  const entries = await listDirectory(sessionId, dirPath)
  return filterEntries(entries, filterQuery)
}

export const FileCompletionMenu = forwardRef<FileCompletionMenuRef, FileCompletionMenuProps>(
  function FileCompletionMenu(
    { command, editor, items, onExit, query, range, sessionId: sessionIdProp },
    ref,
  ) {
    const activeSessionId = useSessionStore((state) => state.activeSessionId)
    const sessionId = sessionIdProp ?? activeSessionId
    const { dirPath, filterQuery } = useMemo(() => parseSuggestionQuery(query), [query])
    const breadcrumbs = useMemo(() => buildBreadcrumbs(dirPath), [dirPath])
    const listRef = useRef<HTMLDivElement>(null)
    const [selectedIndex, setSelectedIndex] = useState(0)
    const filteredEntries = useMemo(
      () => filterEntries(items as FileEntry[], filterQuery),
      [filterQuery, items],
    )

    useEffect(() => {
      setSelectedIndex(0)
    }, [dirPath, filterQuery])

    useEffect(() => {
      setSelectedIndex((current) => {
        if (filteredEntries.length === 0) return 0
        return Math.min(current, filteredEntries.length - 1)
      })
    }, [filteredEntries.length])

    useEffect(() => {
      const element = listRef.current?.querySelector<HTMLElement>(`[data-index="${selectedIndex}"]`)
      element?.scrollIntoView({ block: "nearest" })
    }, [selectedIndex])

    const replaceQuery = (nextDirPath: string) => {
      const nextValue = nextDirPath === ROOT_DIR ? "@" : `@${nextDirPath}/`
      editor.chain().focus().insertContentAt(range, nextValue).run()
    }

    const handleSelect = (entry: FileEntry) => {
      if (entry.is_dir) {
        replaceQuery(entry.path)
        return
      }

      command({
        is_dir: false,
        name: entry.name,
        path: entry.path,
      })
    }

    const handleNavigateUp = () => {
      replaceQuery(getParentDir(dirPath))
    }

    useImperativeHandle(
      ref,
      () => ({
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === "ArrowDown") {
            event.preventDefault()
            if (filteredEntries.length > 0) {
              setSelectedIndex((current) => (current + 1) % filteredEntries.length)
            }
            return true
          }

          if (event.key === "ArrowUp") {
            event.preventDefault()
            if (filteredEntries.length > 0) {
              setSelectedIndex(
                (current) => (current - 1 + filteredEntries.length) % filteredEntries.length,
              )
            }
            return true
          }

          if (event.key === "Enter") {
            event.preventDefault()
            const entry = filteredEntries[selectedIndex]
            if (entry) {
              handleSelect(entry)
            }
            return true
          }

          if (event.key === "Escape") {
            event.preventDefault()
            onExit?.()
            return true
          }

          return false
        },
      }),
      [filteredEntries, onExit, selectedIndex],
    )

    return (
      <div className="max-h-80 overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-lg">
        <div className="flex items-center gap-1 border-b border-[hsl(var(--border))] px-2 py-1.5">
          <button
            type="button"
            onMouseDown={(event) => {
              event.preventDefault()
              if (dirPath !== ROOT_DIR) {
                handleNavigateUp()
              }
            }}
            disabled={dirPath === ROOT_DIR}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--accent-foreground))] disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="返回上级目录"
          >
            <ChevronLeft size={14} />
          </button>
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto text-[11px] text-[hsl(var(--muted-foreground))]">
            {breadcrumbs.map((crumb, index) => (
              <div key={crumb.path} className="flex items-center gap-1">
                {index > 0 && <ChevronRight size={12} className="shrink-0" />}
                <button
                  type="button"
                  onMouseDown={(event) => {
                    event.preventDefault()
                    replaceQuery(crumb.path)
                  }}
                  className="shrink-0 rounded-md px-1.5 py-0.5 transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--accent-foreground))]"
                >
                  {crumb.label}
                </button>
              </div>
            ))}
          </div>
        </div>

        <div ref={listRef} className="max-h-64 overflow-y-auto py-1">
          {!sessionId ? (
            <div className="px-3 py-3 text-sm text-[hsl(var(--destructive))]">缺少会话上下文</div>
          ) : filteredEntries.length === 0 ? (
            <div className="px-3 py-3 text-sm text-[hsl(var(--muted-foreground))]">
              没有匹配的文件或目录
            </div>
          ) : (
            filteredEntries.map((entry, index) => (
              <button
                key={entry.path}
                data-index={index}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault()
                  handleSelect(entry)
                }}
                className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors ${
                  index === selectedIndex
                    ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                    : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
                }`}
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
                  {entry.is_dir ? (
                    <Folder size={14} className="text-[hsl(var(--primary))]" />
                  ) : (
                    <File size={14} className="text-[hsl(var(--muted-foreground))]" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{entry.name}</span>
                  <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
                    {entry.path}
                  </span>
                </span>
                {entry.is_dir && <ChevronRight size={14} className="shrink-0 opacity-60" />}
              </button>
            ))
          )}
        </div>
      </div>
    )
  },
)
