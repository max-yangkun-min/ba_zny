import { useSessionStore, useUiStore } from "@blade-hq/agent-kit/react"
import { PanelRight } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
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

export function FilePreviewTab() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const [treeOpen, setTreeOpen] = useState(false)
  const [treePinned, setTreePinned] = useState(false)
  const [fileTreeExpandedDirs, setFileTreeExpandedDirs] = useState<Set<string>>(() => new Set(["."]))
  const closeTimerRef = useRef<number | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current === null) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const openTree = useCallback(() => {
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
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      setTreeOpen(false)
      closeTimerRef.current = null
    }, TREE_CLOSE_DELAY_MS)
  }, [clearCloseTimer])

  useEffect(() => {
    return () => clearCloseTimer()
  }, [clearCloseTimer])

  const pinTree = useCallback(() => {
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
          <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
        </Suspense>
      ) : null}
    </div>
  )

  const fileTreePane = activeSessionId ? (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
      <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border-light,var(--border)))] px-3 py-1.5">
        <span className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]">项目文件</span>
        {treePinned ? (
          <button
            type="button"
            onClick={unpinTree}
            className="grid h-6 w-6 place-items-center rounded-md text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))]/10"
            title="取消固定"
          >
            <PanelRight size={13} />
          </button>
        ) : (
          <button
            type="button"
            onClick={pinTree}
            className="grid h-6 w-6 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title="固定到右侧面板"
          >
            <PanelRight size={13} />
          </button>
        )}
      </div>
      <WorkspaceFilesPanel
        sessionId={activeSessionId}
        className="min-h-0 flex-1 px-2 py-1"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        title=""
        rootPath="."
        expandedDirs={fileTreeExpandedDirs}
        onExpandedDirsChange={setFileTreeExpandedDirs}
      />
    </div>
  ) : null

  if (treePinned && fileTreePane) {
    return (
      <PanelGroup direction="horizontal" className="h-full min-h-0">
        <Panel defaultSize={58} minSize={30}>
          {previewPane}
        </Panel>
        <PanelResizeHandle className="w-px cursor-col-resize bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />
        <Panel defaultSize={42} minSize={26}>
          {fileTreePane}
        </Panel>
      </PanelGroup>
    )
  }

  return (
    <div className="relative flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{previewPane}</div>

      {activeSessionId && (
        <Popover open={treeOpen} onOpenChange={handleTreeOpenChange}>
          <div className="pointer-events-none absolute bottom-0 right-0 top-0 z-[4] flex w-8 items-start justify-center bg-transparent">
            <PopoverTrigger asChild>
              <button
                type="button"
                onPointerEnter={openTree}
                onPointerLeave={scheduleCloseTree}
                onFocus={openTree}
                className="pointer-events-auto mt-[68px] flex min-h-[72px] w-8 items-center justify-center rounded-l-lg border border-r-0 border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[11px] font-medium text-[hsl(var(--muted-foreground))] shadow-[-8px_8px_24px_rgba(15,23,42,.08)] transition-colors hover:bg-[hsl(var(--card))] hover:text-[hsl(var(--foreground))]"
                style={{ writingMode: "vertical-rl", letterSpacing: "0.08em" }}
                title="项目文件"
              >
                项目文件
              </button>
            </PopoverTrigger>
          </div>
          <PopoverContent
            side="left"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            onPointerEnter={openTree}
            onPointerLeave={scheduleCloseTree}
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="h-[min(640px,calc(100vh-140px))] w-[360px] max-w-[calc(100vw-48px)] gap-0 overflow-hidden p-0"
          >
            {fileTreePane}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
