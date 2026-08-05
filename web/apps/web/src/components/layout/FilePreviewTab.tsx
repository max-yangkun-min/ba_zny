import { useUiStore } from "@/agent"
import { FolderTree, Monitor, Pin } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSurfaceScope } from "./use-surface-scope"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")

const TREE_CLOSE_DELAY_MS = 220
type BrowseLocation = "workspace" | "home"

export function FilePreviewTab({
  sessionId,
  compactLayout = false,
  modeControlledByTabBar = false,
}: {
  sessionId: string
  compactLayout?: boolean
  /** 预览/代码切换由文件区顶栏接管（普通聊天场景）。 */
  modeControlledByTabBar?: boolean
}) {
  const [surfaceAnchorRef, surfaceScopeClass] = useSurfaceScope()
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const [treeOpen, setTreeOpen] = useState(false)
  const [treePinned, setTreePinned] = useState(!compactLayout)
  const [browseLocation, setBrowseLocation] = useState<BrowseLocation>("workspace")
  const [workspaceExpandedDirs, setWorkspaceExpandedDirs] = useState<Set<string>>(() => new Set(["."]))
  const [homeExpandedDirs, setHomeExpandedDirs] = useState<Set<string>>(() => new Set(["/root"]))
  const closeTimerRef = useRef<number | null>(null)
  const pointerInsideTreeAreaRef = useRef(false)
  const currentRootPath = browseLocation === "workspace" ? "." : "/root"
  const currentTitle = browseLocation === "workspace" ? "工作空间" : "我的文件"
  const currentExpandedDirs = browseLocation === "workspace" ? workspaceExpandedDirs : homeExpandedDirs
  const setCurrentExpandedDirs = browseLocation === "workspace" ? setWorkspaceExpandedDirs : setHomeExpandedDirs

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current === null) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const openTree = useCallback(() => {
    pointerInsideTreeAreaRef.current = true
    clearCloseTimer()
    setTreeOpen(true)
  }, [clearCloseTimer])

  const handleTreeOpenChange = useCallback(
    (open: boolean) => {
      clearCloseTimer()
      setTreeOpen(open)
    },
    [clearCloseTimer],
  )

  const scheduleCloseTree = useCallback(() => {
    pointerInsideTreeAreaRef.current = false
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      if (!pointerInsideTreeAreaRef.current) {
        setTreeOpen(false)
      }
      closeTimerRef.current = null
    }, TREE_CLOSE_DELAY_MS)
  }, [clearCloseTimer])

  useEffect(() => {
    return () => clearCloseTimer()
  }, [clearCloseTimer])

  const pinTree = useCallback(() => {
    pointerInsideTreeAreaRef.current = false
    clearCloseTimer()
    setTreeOpen(false)
    setTreePinned(true)
  }, [clearCloseTimer])

  const unpinTree = useCallback(() => {
    setTreePinned(false)
  }, [])

  const previewPane = (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {artifacts.length > 0 ? (
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
              加载预览面板中...
            </div>
          }
        >
          <PreviewPanel
            artifacts={artifacts}
            activeIndex={activeIndex}
            modeControlledByTabBar={modeControlledByTabBar}
            compactLayout={compactLayout}
          />
        </Suspense>
      ) : (
        <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
          请选择文件树中的文件以打开文件。
        </div>
      )}
    </div>
  )

  const fileTreePane = (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
      <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border-light,var(--border)))] px-3 py-1.5">
        <div className="file-location-tabs flex min-w-0 flex-1 items-center gap-0.5 rounded-lg bg-[hsl(var(--muted))]/60 p-0.5 text-[11px] font-medium">
          <button
            type="button"
            onClick={() => setBrowseLocation("workspace")}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1 transition-colors ${
              browseLocation === "workspace"
                ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            <FolderTree size={12} />
            <span>工作空间</span>
          </button>
          <button
            type="button"
            onClick={() => setBrowseLocation("home")}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1 transition-colors ${
              browseLocation === "home"
                ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            <Monitor size={12} />
            <span>我的文件</span>
          </button>
        </div>
        {/* 图钉表达"固定"语义：固定中高亮实心，未固定灰色描边。 */}
        {treePinned ? (
          <button
            type="button"
            onClick={unpinTree}
            className="grid h-6 w-6 place-items-center rounded-md text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))]/10"
            title="已固定，点击改为自动弹出"
            aria-pressed="true"
          >
            <Pin size={14} className="fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={pinTree}
            className="grid h-6 w-6 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title="固定到右侧"
            aria-pressed="false"
          >
            <Pin size={14} />
          </button>
        )}
      </div>
      <WorkspaceFilesPanel
        key={`${sessionId}-${currentRootPath}`}
        sessionId={sessionId}
        className="min-h-0 flex-1 px-1 py-1"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto text-[12.5px] [&_.size-5]:size-4 [&_.size-4]:size-3.5"
        title={compactLayout ? "" : currentTitle}
        rootPath={currentRootPath}
        expandedDirs={currentExpandedDirs}
        onExpandedDirsChange={setCurrentExpandedDirs}
      />
    </div>
  )

  if (treePinned) {
    // 原型 1b：宽预览 + 右侧窄文件树，默认较窄但可拖动调整宽度。
    return (
      <PanelGroup
        autoSaveId="right-panel-file-preview-v3"
        direction="horizontal"
        className="h-full min-h-0"
      >
        <Panel id="file-preview-content" order={1} defaultSize={compactLayout ? 66 : 70} minSize={45}>
          {previewPane}
        </Panel>
        <PanelResizeHandle className="w-[3px] cursor-col-resize bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />
        <Panel
          id="file-preview-tree"
          order={2}
          defaultSize={compactLayout ? 34 : 30}
          minSize={20}
          maxSize={compactLayout ? 46 : 50}
        >
          {fileTreePane}
        </Panel>
      </PanelGroup>
    )
  }

  return (
    <div ref={surfaceAnchorRef} className="relative flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{previewPane}</div>

      <Popover open={treeOpen} onOpenChange={handleTreeOpenChange}>
        <div
          className={`pointer-events-none absolute right-0 top-0 z-[4] flex items-start justify-center bg-transparent ${
            compactLayout ? "h-10 w-10 p-1" : "bottom-0 w-8"
          }`}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              onPointerEnter={compactLayout ? undefined : openTree}
              onPointerLeave={compactLayout ? undefined : scheduleCloseTree}
              onFocus={compactLayout ? undefined : openTree}
              className={
                compactLayout
                  ? "pointer-events-auto grid h-8 w-8 place-items-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] shadow-sm transition-colors hover:text-[hsl(var(--foreground))]"
                  : "pointer-events-auto mt-[68px] flex min-h-[72px] w-8 items-center justify-center rounded-l-lg border border-r-0 border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[11px] font-medium text-[hsl(var(--muted-foreground))] shadow-[-8px_8px_24px_rgba(15,23,42,.08)] transition-colors hover:bg-[hsl(var(--card))] hover:text-[hsl(var(--foreground))]"
              }
              style={compactLayout ? undefined : { writingMode: "vertical-rl", letterSpacing: "0.08em" }}
              title={compactLayout ? "打开文件列表" : "文件"}
              aria-label={compactLayout ? "打开文件列表" : undefined}
            >
              {compactLayout ? <FolderTree size={14} /> : "文件"}
            </button>
          </PopoverTrigger>
        </div>
        <PopoverContent
          side="left"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          onPointerEnter={compactLayout ? undefined : openTree}
          onPointerLeave={compactLayout ? undefined : scheduleCloseTree}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          className={`h-[min(640px,calc(100vh-140px))] w-[360px] max-w-[calc(100vw-48px)] gap-0 overflow-hidden p-0 ${surfaceScopeClass}`}
        >
          {fileTreePane}
        </PopoverContent>
      </Popover>
    </div>
  )
}
