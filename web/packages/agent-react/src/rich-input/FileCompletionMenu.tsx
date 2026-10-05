import { isPluginSuggestionItem, isPluginSuggestionError, type PluginSuggestionItem, type PluginSuggestionError } from "./extensions/plugin-mention"
import { isTopicAssetSuggestionItem, isTopicAssetSuggestionError, type TopicAssetSuggestionItem, type TopicAssetSuggestionError } from "./extensions/topic-asset-mention"
import type { SuggestionProps } from "@tiptap/suggestion"
import { BookOpen, ChevronRight, File, Folder } from "lucide-react"
import { forwardRef, useCallback, useImperativeHandle, useMemo, useState } from "react"
import type { BladeClient, FileEntry } from "@blade-hq/agent-client"
import { filterKbSuggestions } from "./lib/kb-suggestions"
import { getLastUserHomeRuntime, getUserHomeRuntime, listUserHomeDir, type UserHomeRuntime } from "./lib/user-home"
import type { FileSuggestionItem } from "./extensions/file-mention"
import { isKbSuggestionItem, type KbSuggestionItem } from "./extensions/kb-mention"

const ROOT_DIR = "."


/**
 * `session` 浏览当前会话的工作空间（相对路径，需要会话）；`userHome` 浏览用户
 * 云电脑的 HOME（`/root/...` 绝对路径），首页还没有会话时用这一种。两种模式
 * 的条目由调用方拉好后传进来，这里只负责过滤和渲染。
 */
export type FileBrowseScope = "session" | "userHome"

/** `@` 菜单选中的条目：文件（插 fileMention）或知识库（插 kbMention）。 */
export type MentionSuggestionItem = FileSuggestionItem | PluginSuggestionItem | KbSuggestionItem | TopicAssetSuggestionItem

/**
 * `items` 里可以混着知识库候选（`kind: "kb"`）和文件条目：知识库来自 blade_hub
 * `/api/kb`，文件来自会话工作区或云电脑 HOME。菜单把两者拆成「知识库 / 文件」
 * 两组渲染，键盘上下键跨组连续移动。
 */
export interface FileCompletionMenuProps
  extends Omit<SuggestionProps<FileSuggestionItem, FileSuggestionItem>, "command" | "items"> {
  items: Array<FileEntry | PluginSuggestionError | PluginSuggestionItem | KbSuggestionItem | TopicAssetSuggestionItem | TopicAssetSuggestionError>
  command: (props: MentionSuggestionItem) => void
  onExit?: () => void
  sessionId?: string | null
  scope?: FileBrowseScope
}

export interface FileCompletionMenuRef {
  onKeyDown: (event: KeyboardEvent) => boolean
}

/** Close the body-mounted suggestion menu when the user taps outside it. */
export function installSuggestionOutsideDismiss(
  container: HTMLElement,
  onDismiss: () => void,
): () => void {
  const onPointerDown = (event: PointerEvent) => {
    const target = event.target
    if (!(target instanceof Node) || !container.contains(target)) {
      onDismiss()
    }
  }
  document.addEventListener("pointerdown", onPointerDown, true)
  return () => document.removeEventListener("pointerdown", onPointerDown, true)
}

interface ParsedQuery {
  dirPath: string
  filterQuery: string
}

// 引用文件时一律跳过的条目：依赖目录和编译中间产物。它们对用户没有引用价值，
// 只会把真正想选的文件淹掉。规则只作用在补全菜单这一侧——`/api/agent-board/ls`
// 还被软件工厂的「选择云电脑文件夹」用着，那里需要看到完整目录。
const SKIP_ENTRY_NAMES = new Set(["__pycache__", "node_modules", "venv", "Thumbs.db"])
const SKIP_ENTRY_SUFFIXES = [".pyc", ".pyo"]

function isVisibleEntry(entry: FileEntry) {
  if (entry.name.startsWith(".") || SKIP_ENTRY_NAMES.has(entry.name)) {
    return false
  }
  const name = entry.name.toLowerCase()
  return !SKIP_ENTRY_SUFFIXES.some((suffix) => name.endsWith(suffix))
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

async function listDirectory(client: BladeClient, sessionId: string, dirPath: string) {
  const entries = await client.sessions.listDir(sessionId, dirPath)
  return entries.filter(isVisibleEntry)
}

export async function getFileSuggestionItems(client: BladeClient, sessionId: string | null, query: string) {
  if (!sessionId) return []

  const { dirPath, filterQuery } = parseSuggestionQuery(query)
  const entries = await listDirectory(client, sessionId, dirPath)
  return filterEntries(entries, filterQuery)
}

/**
 * 云电脑 HOME 模式下的 query 解析。和会话模式不同，这里的路径始终是绝对
 * 路径：选中目录后编辑器插入的是 `@/root/文档/`，下一次补全就从这个绝对
 * 路径继续往下走。不在 HOME 之下的输入一律当成在 HOME 根目录里按名字过滤。
 */
export function parseUserHomeQuery(
  query: string,
  { homePath, separator }: UserHomeRuntime,
): ParsedQuery {
  if (!query.startsWith(homePath)) {
    return { dirPath: homePath, filterQuery: query }
  }
  if (query.endsWith(separator)) {
    return { dirPath: query.slice(0, -1) || homePath, filterQuery: "" }
  }
  const cut = query.lastIndexOf(separator)
  return {
    dirPath: cut <= 0 ? homePath : query.slice(0, cut),
    filterQuery: query.slice(cut + 1),
  }
}

export async function getUserHomeSuggestionItems(client: BladeClient, query: string): Promise<FileEntry[]> {
  const runtime = await getUserHomeRuntime(client)
  const { dirPath, filterQuery } = parseUserHomeQuery(query, runtime)
  let entries: FileEntry[]
  try {
    // 用户可能手输了 HOME 之外的路径，后端会拒绝；补全菜单安静地给空列表，
    // 不要把它变成报错弹窗。
    entries = (await listUserHomeDir(client, dirPath)).map((entry) => ({
      ...entry,
      created_at: 0,
    }))
  } catch {
    return []
  }
  return filterEntries(entries, filterQuery)
}

export const FileCompletionMenu = forwardRef<FileCompletionMenuRef, FileCompletionMenuProps>(
  function FileCompletionMenu(
    { command, editor, items, onExit, query, range, scope = "session", sessionId: sessionIdProp },
    ref,
  ) {
    const sessionId = sessionIdProp ?? null
    // 云电脑模式的条目在 getUserHomeSuggestionItems 里已经按目录和名字过滤过，
    // 这里不再解析一次路径——分隔符取决于云电脑的操作系统。
    const { dirPath, filterQuery } = useMemo(
      () =>
        scope === "userHome"
          ? { dirPath: query, filterQuery: "" }
          : parseSuggestionQuery(query),
      [query, scope],
    )
    const { pluginItems, pluginError, kbItems, fileItems, topicItems, topicError } = useMemo(() => {
      let pluginError: string | undefined
      const pluginItems: PluginSuggestionItem[] = []
      const kbs: KbSuggestionItem[] = []
      const files: FileEntry[] = []
      const topicItems: TopicAssetSuggestionItem[] = []
      let topicError: string | undefined
      for (const item of items) {
        if (isPluginSuggestionError(item)) pluginError = item.message
        else if (isPluginSuggestionItem(item)) pluginItems.push(item)
        else if (isTopicAssetSuggestionItem(item)) topicItems.push(item)
        else if (isTopicAssetSuggestionError(item)) topicError = item.message
        else if (isKbSuggestionItem(item)) kbs.push(item)
        else files.push(item)
      }
      // 知识库按用户敲的原始 query 过滤（两种文件模式下 query 语义不同，但对知识库
      // 而言只要出现路径分隔符就说明在翻目录，分组直接收起）。
      return { pluginItems, pluginError, kbItems: filterKbSuggestions(kbs, query), fileItems: files, topicItems, topicError }
    }, [items, query])
    return (
      <FileCompletionMenuContent
        key={`${scope}:${sessionId ?? "none"}:${dirPath}:${filterQuery}:${kbItems.length}`}
        ref={ref}
        command={command}
        editor={editor}
        filterQuery={filterQuery}
        items={fileItems}
        pluginError={pluginError}
        pluginItems={pluginItems}
        kbItems={kbItems}
        topicItems={topicItems}
        topicError={topicError}
        onExit={onExit}
        range={range}
        scope={scope}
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
    pluginError?: string
    pluginItems: PluginSuggestionItem[]
    kbItems: KbSuggestionItem[]
    topicItems: TopicAssetSuggestionItem[]
    topicError?: string
    onExit?: () => void
    range: FileCompletionMenuProps["range"]
    scope: FileBrowseScope
    sessionId?: string | null
  }
>(function FileCompletionMenuContent(
  { command, editor, filterQuery, items, pluginItems, pluginError, kbItems, topicItems, topicError, onExit, range, scope, sessionId },
  ref,
) {
  const [rawSelectedIndex, setRawSelectedIndex] = useState(0)
  const filteredEntries = useMemo(() => filterEntries(items, filterQuery), [filterQuery, items])
  // 键盘导航的扁平列表：知识库在前、文件在后，索引连续。
  const navigableItems = useMemo<Array<PluginSuggestionItem | KbSuggestionItem | TopicAssetSuggestionItem | FileEntry>>(
    () => [...pluginItems, ...kbItems, ...topicItems, ...filteredEntries],
    [filteredEntries, pluginItems, kbItems, topicItems],
  )
  const selectedIndex =
    navigableItems.length === 0 ? 0 : Math.min(rawSelectedIndex, navigableItems.length - 1)

  const handleSelect = useCallback(
    (entry: PluginSuggestionItem | KbSuggestionItem | TopicAssetSuggestionItem | FileEntry) => {
      if (isPluginSuggestionItem(entry) || isKbSuggestionItem(entry) || isTopicAssetSuggestionItem(entry)) {
        command(entry)
        return
      }
      if (entry.is_dir) {
        // 云电脑可能是 Windows daemon，子目录分隔符按它的操作系统来。
        const separator = scope === "userHome" ? getLastUserHomeRuntime().separator : "/"
        const nextValue = entry.path === ROOT_DIR ? "@" : `@${entry.path}${separator}`
        editor.chain().focus().insertContentAt(range, nextValue).run()
        return
      }

      command({
        is_dir: false,
        name: entry.name,
        path: entry.path,
      })
    },
    [command, editor, range, scope],
  )

  useImperativeHandle(
    ref,
    () => ({
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "ArrowDown") {
          event.preventDefault()
          if (navigableItems.length > 0) {
            setRawSelectedIndex((current) => (current + 1) % navigableItems.length)
          }
          return true
        }

        if (event.key === "ArrowUp") {
          event.preventDefault()
          if (navigableItems.length > 0) {
            setRawSelectedIndex(
              (current) => (current - 1 + navigableItems.length) % navigableItems.length,
            )
          }
          return true
        }

        if (event.key === "Enter") {
          event.preventDefault()
          const entry = navigableItems[selectedIndex]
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
    [handleSelect, navigableItems, onExit, selectedIndex],
  )

  const rowClassName = (index: number) =>
    `flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors ${
      index === selectedIndex
        ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
        : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
    }`
  const selectedRef = (index: number) => (element: HTMLButtonElement | null) => {
    if (element && index === selectedIndex) {
      element.scrollIntoView({ block: "nearest" })
    }
  }
  const showGroupLabels = pluginItems.length > 0 || kbItems.length > 0 || topicItems.length > 0 || Boolean(topicError)
  const fileEmptyLabel =
    scope === "session" && !sessionId ? "暂无会话" : filteredEntries.length === 0 ? "没有文件" : null

  return (
    <div className="max-h-64 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-[var(--swf-shadow-overlay)]">
      {pluginError ? <output className="block px-3 py-2 text-xs text-muted-foreground">{pluginError}</output> : null}
      {pluginItems.map((item, index) => (
        <button key={`${item.plugin}:${item.server}:${item.id}`} ref={selectedRef(index)} type="button"
          className={rowClassName(index)} onMouseDown={(event) => { event.preventDefault(); handleSelect(item) }}>
          {item.icon ? <img src={item.icon} alt="" width={16} height={16} className="shrink-0" /> : <BookOpen size={14} />}
          <span className="truncate">{item.label}</span>
          <span className="ml-auto truncate text-xs text-muted-foreground">{item.display_name}</span>
        </button>
      ))}
      {kbItems.length > 0 ? (
        <>
          <div className="px-3 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            知识库
          </div>
          {kbItems.map((item, index) => (
            <button
              key={`kb-${item.kbId}`}
              ref={selectedRef(pluginItems.length + index)}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault()
                handleSelect(item)
              }}
              className={rowClassName(pluginItems.length + index)}
            >
              <BookOpen size={14} className="shrink-0 text-[hsl(var(--primary))]" />
              <span className="truncate">{item.name}</span>
              {item.description ? (
                <span className="ml-auto max-w-[50%] truncate text-xs text-[hsl(var(--muted-foreground))]">
                  {item.description}
                </span>
              ) : null}
            </button>
          ))}
        </>
      ) : null}
      {topicItems.length > 0 || topicError ? (
        <>
          <div className="px-3 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">主题资产</div>
          {topicError ? <output className="block px-3 py-2 text-xs text-muted-foreground">{topicError}</output> : null}
          {topicItems.map((item, topicIndex) => {
            const index = pluginItems.length + kbItems.length + topicIndex
            return <button key={`${item.topic_id}:${item.path}`} ref={selectedRef(index)} type="button" title={item.path} className={rowClassName(index)} onMouseDown={(event) => { event.preventDefault(); handleSelect(item) }}>
              <File size={14} className="shrink-0 text-muted-foreground" /><span className="truncate">{item.path}</span>
            </button>
          })}
        </>
      ) : null}
      {showGroupLabels ? (
        <div className="px-3 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
          文件
        </div>
      ) : null}
      {fileEmptyLabel ? (
        <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">{fileEmptyLabel}</div>
      ) : (
        filteredEntries.map((entry, fileIndex) => {
          const index = pluginItems.length + kbItems.length + topicItems.length + fileIndex
          return (
            <button
              key={entry.path}
              ref={selectedRef(index)}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault()
                handleSelect(entry)
              }}
              className={rowClassName(index)}
            >
              {entry.is_dir ? (
                <Folder size={14} className="shrink-0 text-[hsl(var(--primary))]" />
              ) : (
                <File size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              )}
              <span className="truncate">{entry.name}</span>
              {entry.is_dir && <ChevronRight size={12} className="ml-auto shrink-0 opacity-40" />}
            </button>
          )
        })
      )}
    </div>
  )
})
