import { sessionsApi, useSessionStore, useUiStore } from "@blade-hq/agent-kit/react"
import {
  ChevronRight,
  File,
  FileCode2,
  FileImage,
  FileText,
  FolderOpen,
  Loader2,
} from "lucide-react"
import type { Dispatch, ReactNode, SetStateAction } from "react"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { cn } from "../../lib/utils"
import { openFileInPreview } from "./open-file"

type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]

type DirState =
  | { status: "idle" | "loading"; entries: FileEntry[] }
  | { status: "ready"; entries: FileEntry[] }
  | { status: "error"; entries: FileEntry[]; error: string }

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "css",
  "json",
  "yaml",
  "yml",
  "toml",
  "sh",
  "sql",
])
const CLOSE_DELAY = 150
const MENU_GAP = 8
const MENU_WIDTH = 280
const MENU_MAX_HEIGHT = 360
const VIEWPORT_MARGIN = 12

interface FileBrowserFabProps {
  sessionId: string | null
}

export function FileBrowserFab({ sessionId }: FileBrowserFabProps) {
  if (!sessionId) return null

  return <FileBrowserFabInner key={sessionId} sessionId={sessionId} />
}

function FileBrowserFabInner({ sessionId }: { sessionId: string }) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const getSessionId = useEffectEvent(() => sessionId)
  const pushArtifact = useUiStore((s) => s.pushArtifact)
  const [isOpen, setIsOpen] = useState(false)
  const [buttonRect, setButtonRect] = useState<DOMRect | null>(null)
  const [dirStates, setDirStates] = useState<Record<string, DirState>>({})
  const [openPath, setOpenPath] = useState<string[]>([])
  const [anchors, setAnchors] = useState<Record<string, DOMRect>>({})

  const cancelScheduledClose = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  const closePopover = () => {
    cancelScheduledClose()
    setIsOpen(false)
    setOpenPath([])
  }

  const handleDismiss = useEffectEvent(() => {
    closePopover()
  })

  useEffect(() => {
    if (!isOpen || !sessionId) return
    void ensureDirLoaded(sessionId, ".", setDirStates, getSessionId)

    const updatePosition = () => {
      setButtonRect(buttonRef.current?.getBoundingClientRect() ?? null)
    }

    updatePosition()
    window.addEventListener("resize", updatePosition)

    return () => {
      window.removeEventListener("resize", updatePosition)
    }
  }, [isOpen, sessionId, getSessionId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: handleDismiss is a useEffectEvent (stable ref)
  useEffect(() => {
    if (!isOpen) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return

      if (
        buttonRef.current?.contains(target) ||
        (target instanceof Element && target.closest("[data-file-menu]"))
      ) {
        return
      }

      handleDismiss()
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        handleDismiss()
      }
    }

    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeyDown)

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [isOpen])

  useEffect(
    () => () => {
      if (closeTimerRef.current) {
        window.clearTimeout(closeTimerRef.current)
      }
    },
    [],
  )

  const rootPosition = useMemo(() => {
    if (!buttonRect) return null
    const left = clamp(buttonRect.right - MENU_WIDTH, VIEWPORT_MARGIN, getMaxMenuLeft())
    const aboveTop = buttonRect.top - MENU_GAP - MENU_MAX_HEIGHT
    const belowTop = buttonRect.bottom + MENU_GAP
    const top =
      aboveTop >= VIEWPORT_MARGIN ? aboveTop : clamp(belowTop, VIEWPORT_MARGIN, getMaxMenuTop())

    return { left, top }
  }, [buttonRect])
  const scheduleTrim = (keepDepth: number) => {
    cancelScheduledClose()
    closeTimerRef.current = window.setTimeout(() => {
      setOpenPath((current) => current.slice(0, keepDepth))
    }, CLOSE_DELAY)
  }

  const handleToggle = () => {
    if (isOpen) {
      closePopover()
      return
    }

    setDirStates({})
    setButtonRect(buttonRef.current?.getBoundingClientRect() ?? null)
    setIsOpen(true)
  }

  const handleFileClick = async (entry: FileEntry) => {
    const originSessionId = sessionId
    closePopover()
    await openFileInPreview(sessionId, entry.path, entry.name, pushArtifact, () => {
      // Check global active session — sessionIdRef is unreliable after unmount
      return useSessionStore.getState().activeSessionId === originSessionId
    })
  }

  const handleFolderEnter = async (entry: FileEntry, depth: number, element: HTMLButtonElement) => {
    cancelScheduledClose()
    setAnchors((current) => ({ ...current, [entry.path]: element.getBoundingClientRect() }))
    setOpenPath((current) => [...current.slice(0, depth), entry.path])
    await ensureDirLoaded(sessionId, entry.path, setDirStates, getSessionId)
  }

  const rootState = dirStates["."]

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        className={cn(
          "absolute bottom-4 right-4 z-20 inline-flex h-11 w-11 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))]/95 text-[hsl(var(--foreground))] shadow-xl backdrop-blur transition hover:bg-[hsl(var(--accent))]",
          isOpen && "bg-[hsl(var(--accent))]",
        )}
        title="浏览工作区文件"
      >
        <FolderOpen size={18} />
      </button>
      {isOpen && buttonRect && rootPosition && typeof document !== "undefined"
        ? createPortal(
            <div
              id="preview-file-browser-portal"
              className="fixed inset-0 z-40"
              role="presentation"
            >
              <FileMenu
                depth={0}
                dirPath="."
                dirState={rootState}
                dirStates={dirStates}
                openPath={openPath}
                anchors={anchors}
                onMenuEnter={cancelScheduledClose}
                onMenuLeave={scheduleTrim}
                onFolderEnter={handleFolderEnter}
                onFileClick={handleFileClick}
                position={rootPosition}
                preferLeft
              />
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

interface FileMenuProps {
  depth: number
  dirPath: string
  dirState: DirState | undefined
  dirStates: Record<string, DirState>
  openPath: string[]
  anchors: Record<string, DOMRect>
  onMenuEnter: () => void
  onMenuLeave: (keepDepth: number) => void
  onFolderEnter: (entry: FileEntry, depth: number, element: HTMLButtonElement) => Promise<void>
  onFileClick: (entry: FileEntry) => Promise<void>
  position: { left: number; top: number }
  preferLeft: boolean
}

function FileMenu({
  depth,
  dirPath,
  dirState,
  dirStates,
  openPath,
  anchors,
  onMenuEnter,
  onMenuLeave,
  onFolderEnter,
  onFileClick,
  position,
  preferLeft,
}: FileMenuProps) {
  const activeChildPath = openPath[depth]
  const activeChildState = activeChildPath
    ? dirStateFor(activeChildPath, anchors, openPath, depth)
    : null
  const childRect = activeChildPath ? anchors[activeChildPath] : null

  return (
    <>
      <div
        data-file-menu
        className="fixed z-50 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-2xl"
        role="menu"
        style={{
          left: position.left,
          top: position.top,
          width: MENU_WIDTH,
          maxHeight: MENU_MAX_HEIGHT,
        }}
        onMouseEnter={onMenuEnter}
        onMouseLeave={() => onMenuLeave(depth)}
      >
        <div className="border-b border-[hsl(var(--border))] px-3 py-2 text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))] uppercase">
          {dirPath === "." ? "workspace" : dirPath}
        </div>
        <div className="overflow-y-auto py-1" style={{ maxHeight: MENU_MAX_HEIGHT - 37 }}>
          <MenuContent
            depth={depth}
            dirState={dirState}
            activeChildPath={activeChildPath}
            onFolderEnter={onFolderEnter}
            onFileClick={onFileClick}
            onMenuLeave={onMenuLeave}
          />
        </div>
      </div>
      {activeChildPath && childRect && activeChildState ? (
        <FileMenu
          depth={depth + 1}
          dirPath={activeChildPath}
          dirState={activeChildState}
          dirStates={dirStates}
          openPath={openPath}
          anchors={anchors}
          onMenuEnter={onMenuEnter}
          onMenuLeave={onMenuLeave}
          onFolderEnter={onFolderEnter}
          onFileClick={onFileClick}
          position={getSubmenuPosition(childRect, preferLeft)}
          preferLeft={preferLeft}
        />
      ) : null}
    </>
  )

  function dirStateFor(
    childPath: string,
    currentAnchors: Record<string, DOMRect>,
    currentOpenPath: string[],
    currentDepth: number,
  ) {
    if (!currentAnchors[childPath] || currentOpenPath[currentDepth] !== childPath) {
      return null
    }
    return dirStates[childPath] ?? { status: "loading", entries: [] }
  }

  function getSubmenuPosition(anchorRect: DOMRect, preferLeftSide: boolean) {
    const defaultLeft = preferLeftSide
      ? anchorRect.left - MENU_WIDTH - MENU_GAP
      : anchorRect.right + MENU_GAP
    const alternateLeft = preferLeftSide
      ? anchorRect.right + MENU_GAP
      : anchorRect.left - MENU_WIDTH - MENU_GAP
    const leftCandidate =
      defaultLeft < VIEWPORT_MARGIN || defaultLeft > getMaxMenuLeft() ? alternateLeft : defaultLeft

    return {
      left: clamp(leftCandidate, VIEWPORT_MARGIN, getMaxMenuLeft()),
      top: clamp(anchorRect.top, VIEWPORT_MARGIN, getMaxMenuTop()),
    }
  }
}

interface MenuContentProps {
  depth: number
  dirState: DirState | undefined
  activeChildPath?: string
  onFolderEnter: (entry: FileEntry, depth: number, element: HTMLButtonElement) => Promise<void>
  onFileClick: (entry: FileEntry) => Promise<void>
  onMenuLeave: (keepDepth: number) => void
}

function MenuContent({
  depth,
  dirState,
  activeChildPath,
  onFolderEnter,
  onFileClick,
  onMenuLeave,
}: MenuContentProps) {
  if (!dirState || dirState.status === "loading" || dirState.status === "idle") {
    return <MenuStatus icon={<Loader2 size={14} className="animate-spin" />} label="加载中..." />
  }

  if (dirState.status === "error") {
    return <MenuStatus icon={<FileText size={14} />} label={dirState.error} />
  }

  if (dirState.entries.length === 0) {
    return <MenuStatus icon={<FolderOpen size={14} />} label="空目录" />
  }

  return (
    <>
      {dirState.entries.map((entry) => {
        const isActive = activeChildPath === entry.path

        if (entry.is_dir) {
          return (
            <button
              key={entry.path}
              type="button"
              onMouseEnter={(event) => void onFolderEnter(entry, depth, event.currentTarget)}
              onMouseLeave={() => onMenuLeave(depth)}
              onClick={(event) => {
                event.preventDefault()
                void onFolderEnter(entry, depth, event.currentTarget)
              }}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]",
                isActive && "bg-[hsl(var(--accent))]",
              )}
            >
              <span className="text-[hsl(var(--primary))]">
                <FolderOpen size={14} />
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
            </button>
          )
        }

        return (
          <button
            key={entry.path}
            type="button"
            onMouseEnter={() => onMenuLeave(depth)}
            onClick={() => void onFileClick(entry)}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <span className="text-[hsl(var(--primary))]">{getFileIcon(entry.name)}</span>
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          </button>
        )
      })}
    </>
  )
}

function MenuStatus({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <div className="flex items-center gap-2 px-3 py-3 text-sm text-[hsl(var(--muted-foreground))]">
      <span>{icon}</span>
      <span className="min-w-0 flex-1 break-all">{label}</span>
    </div>
  )
}

function getFileIcon(fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""

  if (IMAGE_EXTS.has(ext)) {
    return <FileImage size={14} />
  }

  if (CODE_EXTS.has(ext)) {
    return <FileCode2 size={14} />
  }

  if (ext === "md" || ext === "markdown") {
    return <FileText size={14} />
  }

  return <File size={14} />
}

async function ensureDirLoaded(
  sessionId: string,
  dirPath: string,
  setDirStates: Dispatch<SetStateAction<Record<string, DirState>>>,
  getSessionId: () => string | null,
) {
  let shouldLoad = false

  setDirStates((current) => {
    const existing = current[dirPath]
    if (existing && (existing.status === "ready" || existing.status === "loading")) {
      return current
    }

    shouldLoad = true
    return { ...current, [dirPath]: { status: "loading", entries: [] } }
  })

  if (!shouldLoad) return

  try {
    const entries = await sessionsApi.listDir(sessionId, dirPath)
    if (getSessionId() !== sessionId) return

    setDirStates((current) => ({ ...current, [dirPath]: { status: "ready", entries } }))
  } catch (error) {
    if (getSessionId() !== sessionId) return

    const message = error instanceof Error ? error.message : "加载失败"
    setDirStates((current) => ({
      ...current,
      [dirPath]: { status: "error", entries: [], error: message },
    }))
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function getMaxMenuLeft() {
  return Math.max(VIEWPORT_MARGIN, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)
}

function getMaxMenuTop() {
  return Math.max(VIEWPORT_MARGIN, window.innerHeight - MENU_MAX_HEIGHT - VIEWPORT_MARGIN)
}
