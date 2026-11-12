import { useUiStore } from "@/agent"
import { Folder, FolderOpen, FolderTree, Monitor, Pin } from "lucide-react"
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

  const fileTreePane = (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="flex h-[38px] shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5">
        <div className="file-location-tabs flex min-w-0 flex-1 items-center gap-0.5 rounded-[8px] bg-muted/65 p-0.5 text-[11.5px] font-medium">
          <button
            type="button"
            onClick={() => setBrowseLocation("workspace")}
            aria-pressed={browseLocation === "workspace"}
            className={`inline-flex h-6 flex-1 items-center justify-center gap-1.5 rounded-[6px] px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              browseLocation === "workspace"
                ? "bg-background font-medium text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <FolderTree size={12} />
            <span>工作空间</span>
          </button>
          <button
            type="button"
            onClick={() => setBrowseLocation("home")}
            aria-pressed={browseLocation === "home"}
            className={`inline-flex h-6 flex-1 items-center justify-center gap-1.5 rounded-[6px] px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              browseLocation === "home"
                ? "bg-background font-medium text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Monitor size={12} />
            <span>我的文件</span>
          </button>
        </div>
        {treePinned ? (
          <button
            type="button"
            onClick={unpinTree}
            className="grid h-7 w-7 place-items-center rounded-[7px] text-primary transition-colors hover:bg-primary/10"
            title="已固定，点击改为自动弹出"
            aria-pressed="true"
          >
            <Pin size={13.5} className="fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={pinTree}
            className="grid h-7 w-7 place-items-center rounded-[7px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="固定到右侧"
            aria-pressed="false"
          >
            <Pin size={13.5} />
          </button>
        )}
      </div>
      <label
        htmlFor={autoOpenSwitchId}
        className="flex shrink-0 cursor-pointer items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 text-[11px] text-muted-foreground"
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

  const navigatorToggle = !treePinned ? (
    <Popover open={treeOpen} onOpenChange={handleTreeOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          onPointerEnter={compactLayout ? undefined : openTree}
          onPointerLeave={compactLayout ? undefined : scheduleCloseTree}
          onFocus={compactLayout ? undefined : openTree}
          className={`grid h-7 w-7 place-items-center rounded-[7px] transition-colors ${
            treeOpen
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
          title="打开文件列表"
          aria-label="打开文件列表"
          aria-expanded={treeOpen}
        >
          {treeOpen ? <FolderOpen size={14.5} aria-hidden="true" /> : <Folder size={14.5} aria-hidden="true" />}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        onPointerEnter={compactLayout ? undefined : openTree}
        onPointerLeave={compactLayout ? undefined : scheduleCloseTree}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        className="h-[min(640px,calc(100vh-140px))] w-[340px] max-w-[calc(100vw-48px)] gap-0 overflow-hidden p-0"
      >
        {fileTreePane}
      </PopoverContent>
    </Popover>
  ) : null

  const previewPane = (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {artifacts.length > 0 ? (
        <PreviewPanel
          sessionId={sessionId}
          artifacts={artifacts}
          activeIndex={activeIndex}
          modeControlledByTabBar={modeControlledByTabBar}
          compactLayout={compactLayout}
          appDevPreviewSessionId={appDevPreviewSessionId}
          trailingActions={navigatorToggle}
        />
      ) : (
        <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
          请选择文件树中的文件以打开文件。
        </div>
      )}
    </div>
  )

  if (treePinned || artifacts.length === 0) {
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

  return <div className="flex h-full min-h-0 min-w-0 flex-col">{previewPane}</div>
}
