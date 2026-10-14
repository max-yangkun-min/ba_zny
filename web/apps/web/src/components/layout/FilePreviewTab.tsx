import { useUiStore } from "@/agent"
import { FolderTree, Monitor, Pin } from "lucide-react"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@blade-hq/ui/composites/resizable"
import { Switch } from "@blade-hq/ui/composites/switch"
import { PanelSeparator, safeLayoutStorage } from "./ResizeHandle"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { PreviewPanel } from "../preview/PreviewPanel"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

const TREE_CLOSE_DELAY_MS = 220
type BrowseLocation = "workspace" | "home"

export function FilePreviewTab({
  sessionId,
  compactLayout = false,
  modeControlledByTabBar = false,
  appDevPreviewSessionId,
}: {
  sessionId: string
  compactLayout?: boolean
  /** 预览/代码切换由文件区顶栏接管（普通聊天场景）。 */
  modeControlledByTabBar?: boolean
  appDevPreviewSessionId?: string
}) {
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const autoOpenFiles = useUiStore((state) => state.rightPanelAutoJump)
  const setAutoOpenFiles = useUiStore((state) => state.setRightPanelAutoJump)
  useEffect(() => {
    useUiStore.setState({ filePreviewVisible: true })
    return () => useUiStore.setState({ filePreviewVisible: false })
  }, [])
  const [treeOpen, setTreeOpen] = useState(false)
  const [treePinned, setTreePinned] = useState(!compactLayout)
  const [browseLocation, setBrowseLocation] = useState<BrowseLocation>("workspace")
  const [workspaceExpandedDirs, setWorkspaceExpandedDirs] = useState<Set<string>>(() => new Set(["."]))
  const [homeExpandedDirs, setHomeExpandedDirs] = useState<Set<string>>(() => new Set(["/root"]))
  const closeTimerRef = useRef<number | null>(null)
  const autoOpenSwitchId = useId()
  // 预览与文件树的宽度按用户拖出来的值记住。
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: "right-panel-file-preview",
    storage: safeLayoutStorage,
  })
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
        <PreviewPanel
          artifacts={artifacts}
          activeIndex={activeIndex}
          modeControlledByTabBar={modeControlledByTabBar}
          compactLayout={compactLayout}
          appDevPreviewSessionId={appDevPreviewSessionId}
        />
      ) : (
        <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
          请选择文件树中的文件以打开文件。
        </div>
      )}
    </div>
  )

  const fileTreePane = (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border-light,var(--border)))] px-3 py-1.5">
        <div className="file-location-tabs flex min-w-0 flex-1 items-center gap-0.5 rounded-lg bg-muted/60 p-0.5 text-[11px] font-medium">
          <button
            type="button"
            onClick={() => setBrowseLocation("workspace")}
            aria-pressed={browseLocation === "workspace"}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              browseLocation === "workspace"
                ? "border-primary/30 bg-primary/10 font-semibold text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <FolderTree size={12} />
            <span>工作空间</span>
          </button>
          <button
            type="button"
            onClick={() => setBrowseLocation("home")}
            aria-pressed={browseLocation === "home"}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              browseLocation === "home"
                ? "border-primary/30 bg-primary/10 font-semibold text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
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
            className="grid h-6 w-6 place-items-center rounded-md text-primary transition-colors hover:bg-primary/10"
            title="已固定，点击改为自动弹出"
            aria-pressed="true"
          >
            <Pin size={14} className="fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={pinTree}
            className="grid h-6 w-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title="固定到右侧"
            aria-pressed="false"
          >
            <Pin size={14} />
          </button>
        )}
      </div>
      <label
        htmlFor={autoOpenSwitchId}
        className="flex shrink-0 cursor-pointer items-center justify-between gap-2 border-b border-border px-3 py-2 text-[11px] text-muted-foreground"
        title="在文件区内自动打开智能体更新的文件；切到其他页面时仅提示有更新"
      >
        <span>自动打开文件</span>
        <Switch
          id={autoOpenSwitchId}
          checked={autoOpenFiles}
          onCheckedChange={setAutoOpenFiles}
          className={`flex h-4 w-7 shrink-0 items-center rounded-full px-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${autoOpenFiles ? "bg-primary" : "bg-muted-foreground/30"}`}
          thumbClassName={`h-3 w-3 rounded-full bg-white transition-transform ${autoOpenFiles ? "translate-x-3" : ""}`}
        />
      </label>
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

  // Keep the tree visible until a file is opened, without changing the user's pin preference.
  if (treePinned || artifacts.length === 0) {
    // 原型 1b：宽预览 + 右侧窄文件树，默认较窄但可拖动调整宽度。
    return (
      <ResizablePanelGroup
        orientation="horizontal"
        className="h-full min-h-0"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
      >
        <ResizablePanel
          id="file-preview-content"
          style={{ overflow: "hidden" }}
          defaultSize={compactLayout ? "66%" : "70%"}
          minSize="45%"
        >
          {previewPane}
        </ResizablePanel>
        <PanelSeparator disableDoubleClick />
        <ResizablePanel
          id="file-preview-tree"
          style={{ overflow: "hidden" }}
          defaultSize={compactLayout ? "34%" : "30%"}
          minSize="20%"
          maxSize={compactLayout ? "46%" : "50%"}
        >
          {fileTreePane}
        </ResizablePanel>
      </ResizablePanelGroup>
    )
  }

  return (
    <div className="relative flex h-full min-h-0">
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
                  ? "pointer-events-auto grid h-8 w-8 place-items-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:text-foreground"
                  : "pointer-events-auto mt-[68px] flex min-h-[72px] w-8 items-center justify-center rounded-l-lg border border-r-0 border-border bg-card text-[11px] font-medium text-muted-foreground shadow-[-8px_8px_24px_rgba(15,23,42,.08)] transition-colors hover:bg-card hover:text-foreground"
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
          className="h-[min(640px,calc(100vh-140px))] w-[360px] max-w-[calc(100vw-48px)] gap-0 overflow-hidden p-0"
        >
          {fileTreePane}
        </PopoverContent>
      </Popover>
    </div>
  )
}
