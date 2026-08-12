import { useConfigStore } from "@/stores/config-store"
import { useMediaQuery } from "@/hooks/use-media-query"
import {
  type PreviewTarget,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useEffect, useLayoutEffect, useMemo, useRef } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "./ResizeHandle"
import { CenterPanel } from "./CenterPanel"
import { RightPanel } from "./RightPanel"
import { SessionTitleBar } from "./SessionTitleBar"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedShell } from "./UnifiedShell"
import { useSessionLayoutController } from "./use-session-layout-controller"
import { useRenderModeStore } from "@/stores/render-mode-store"

const FIXED_BROWSER_PREVIEW_KEY = "__fixed_browser_preview__"
const EMPTY_MESSAGES: never[] = []

function buildFixedBrowserPreviewTarget(browserUrl: string): PreviewTarget | null {
  const trimmed = browserUrl.trim()
  if (!trimmed) return null

  try {
    const parsed = new URL(trimmed)
    const host = parsed.host || parsed.hostname || "网页"
    return {
      type: "url",
      content: parsed.toString(),
      title: `网页 · ${host}`,
      key: FIXED_BROWSER_PREVIEW_KEY,
    }
  } catch {
    return null
  }
}

function FixedBrowserPreviewSync() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const artifacts = useUiStore((state) => state.artifacts)
  const upsertArtifact = useUiStore((state) => state.upsertArtifact)
  const removeArtifactByKey = useUiStore((state) => state.removeArtifactByKey)
  const fixedBrowserPreview = useMemo(
    () => buildFixedBrowserPreviewTarget(browserUrl),
    [browserUrl],
  )
  const currentFixedBrowserArtifact = useMemo(
    () => artifacts.find((artifact) => artifact.key === FIXED_BROWSER_PREVIEW_KEY) ?? null,
    [artifacts],
  )

  useEffect(() => {
    if (!activeSessionId || messages.length === 0 || fixedBrowserPreview == null) {
      removeArtifactByKey(FIXED_BROWSER_PREVIEW_KEY)
      return
    }

    if (
      currentFixedBrowserArtifact?.content === fixedBrowserPreview.content &&
      currentFixedBrowserArtifact?.title === fixedBrowserPreview.title
    ) {
      return
    }

    upsertArtifact(fixedBrowserPreview, { reveal: true, activate: false })
  }, [
    activeSessionId,
    currentFixedBrowserArtifact,
    fixedBrowserPreview,
    messages.length,
    removeArtifactByKey,
    upsertArtifact,
  ])

  return null
}

export function AppShell() {
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((s) => s.setRightPanelCollapsed)
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const wasCompactScreenRef = useRef(false)
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null)
  const {
    sidebarMode,
    handleSidebarModeChange,
    handleRightPanelCollapsedChange,
  } = useSessionLayoutController(activeSessionId)

  useEffect(() => {
    if (isCompactScreen && !wasCompactScreenRef.current) {
      setRightPanelCollapsed(true)
    }
    wasCompactScreenRef.current = isCompactScreen
  }, [isCompactScreen, setRightPanelCollapsed])

  useLayoutEffect(() => {
    if (isCompactScreen) return
    const panel = rightPanelRef.current
    if (!panel) return
    if (rightCollapsed) {
      panel.collapse()
    } else {
      panel.expand()
    }
  }, [isCompactScreen, rightCollapsed])

  // 顶栏放在聊天列内部（与聊天正文同宽），让右侧文件区从最顶部起始。
  const chatHeader = (
    <UnifiedHeader
      centerContent={<SessionTitleBar />}
      onRightPanelCollapsedChange={handleRightPanelCollapsedChange}
    />
  )

  if (renderMode === "lite") {
    return (
      <UnifiedShell
        variant="inner"
        showHeader={false}
        sidebarMode={sidebarMode}
        onSidebarModeChange={handleSidebarModeChange}
      >
        <div className="flex h-full min-w-0 flex-col overflow-hidden">
          <header className="flex h-[52px] shrink-0 items-center justify-center border-b border-[hsl(var(--border))] bg-header-bg px-4">
            <SessionTitleBar />
          </header>
          <div className="min-h-0 flex-1">
            <CenterPanel renderMode="lite" />
          </div>
        </div>
      </UnifiedShell>
    )
  }

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      sidebarMode={sidebarMode}
      onSidebarModeChange={handleSidebarModeChange}
      onRightPanelCollapsedChange={handleRightPanelCollapsedChange}
    >
      <FixedBrowserPreviewSync />
      {isCompactScreen ? (
        // 窄屏只有一列：顶栏必须常驻，否则没有入口收起文件区。
        <div className="flex h-full min-w-0 flex-col overflow-hidden">
          {chatHeader}
          <div className="min-h-0 flex-1">
            {rightCollapsed ? <CenterPanel /> : <RightPanel compactLayout />}
          </div>
        </div>
      ) : (
        <PanelGroup direction="horizontal" autoSaveId="chat-route-main-v1" className="h-full">
          <Panel
            id="chat-route-center"
            order={1}
            defaultSize={55}
            minSize={35}
          >
            <div className="flex h-full min-h-0 flex-col">
              {chatHeader}
              <div className="min-h-0 flex-1">
                <CenterPanel />
              </div>
            </div>
          </Panel>
          <ResizeHandle disabled={rightCollapsed} tabIndex={rightCollapsed ? -1 : 0} />
          <Panel
            ref={rightPanelRef}
            id="chat-route-right"
            order={2}
            defaultSize={45}
            minSize={34}
            collapsedSize={0}
            collapsible
          >
            {rightCollapsed ? null : <RightPanel compactLayout />}
          </Panel>
        </PanelGroup>
      )}
    </UnifiedShell>
  )
}
