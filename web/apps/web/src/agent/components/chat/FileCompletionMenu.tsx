import type { SuggestionProps } from "@tiptap/suggestion"
import { ChevronRight, File, Folder } from "lucide-react"
import { forwardRef, useCallback, useImperativeHandle, useMemo, useState } from "react"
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
    return (
      <FileCompletionMenuContent
        key={`${sessionId ?? "none"}:${dirPath}:${filterQuery}`}
        ref={ref}
        command={command}
        editor={editor}
        filterQuery={filterQuery}
        items={items as FileEntry[]}
        onExit={onExit}
        range={range}
        sessionId={sessionId}
      />
    )
  },
)

const FileCompletionMenuContent = forwardRef<
  FileCompletionMenuRef,
  {
    command: FileCompletionMenuProps["command"]
    editor: FileCompletionMenuProps["editor"]
    filterQuery: string
    items: FileEntry[]
    onExit?: () => void
    range: FileCompletionMenuProps["range"]
    sessionId?: string | null
  }
>(function FileCompletionMenuContent(
  { command, editor, filterQuery, items, onExit, range, sessionId },
  ref,
) {
  const [rawSelectedIndex, setRawSelectedIndex] = useState(0)
  const filteredEntries = useMemo(() => filterEntries(items, filterQuery), [filterQuery, items])
  const selectedIndex =
    filteredEntries.length === 0 ? 0 : Math.min(rawSelectedIndex, filteredEntries.length - 1)

  const handleSelect = useCallback(
    (entry: FileEntry) => {
      if (entry.is_dir) {
        const nextValue = entry.path === ROOT_DIR ? "@" : `@${entry.path}/`
        editor.chain().focus().insertContentAt(range, nextValue).run()
        return
      }

      command({
        is_dir: false,
        name: entry.name,
        path: entry.path,
      })
    },
    [command, editor, range],
  )

  useImperativeHandle(
    ref,
    () => ({
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "ArrowDown") {
          event.preventDefault()
          if (filteredEntries.length > 0) {
            setRawSelectedIndex((current) => (current + 1) % filteredEntries.length)
          }
          return true
        }

        if (event.key === "ArrowUp") {
          event.preventDefault()
          if (filteredEntries.length > 0) {
            setRawSelectedIndex(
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
    [filteredEntries, handleSelect, onExit, selectedIndex],
  )

  return (
    <div className="max-h-64 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-[var(--swf-shadow-overlay)]">
      {!sessionId ? (
        <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">暂无会话</div>
      ) : filteredEntries.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">没有文件</div>
      ) : (
        filteredEntries.map((entry, index) => (
          <button
            key={entry.path}
            ref={(element) => {
              if (element && index === selectedIndex) {
                element.scrollIntoView({ block: "nearest" })
              }
            }}
            type="button"
            onMouseDown={(event) => {
              event.preventDefault()
              handleSelect(entry)
            }}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors ${
              index === selectedIndex
                ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
            }`}
          >
            {entry.is_dir ? (
              <Folder size={14} className="shrink-0 text-[hsl(var(--primary))]" />
            ) : (
              <File size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
            )}
            <span className="truncate">{entry.name}</span>
            {entry.is_dir && <ChevronRight size={12} className="ml-auto shrink-0 opacity-40" />}
          </button>
        ))
      )}
    </div>
  )
})
