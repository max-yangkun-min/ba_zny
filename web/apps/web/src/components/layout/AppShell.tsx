import { useConfigStore } from "@/stores/config-store"
import { useMediaQuery } from "@/hooks/use-media-query"
import { showsSiteVisits } from "@/lib/site-visits"
import {
  type PreviewTarget,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useLocation, useSearch } from "wouter"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "./ResizeHandle"
import { useLiveLocation } from "./RouteTransition"
import { CenterPanel } from "./CenterPanel"
import { RightPanel } from "./RightPanel"
import { SessionTitleBar } from "./SessionTitleBar"
import { SiteVisitsBadge } from "./SiteVisitsBadge"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedShell } from "./UnifiedShell"
import { useSessionLayoutController } from "./use-session-layout-controller"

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

    upsertArtifact(fixedBrowserPreview, { reveal: true, activate: false, source: "system" })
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

/** URL 里的页签名 → 右侧面板内部的页签 id。
 *
 * `/p/` 项目页用的是 `board`，普通对话页的看板页签内部叫 `vibe-board`。两处的
 * `right_panel=board` 应该是同一个意思，所以在这里对齐，不让用户去记两套名字。 */
const RIGHT_PANEL_TAB_ALIASES: Record<string, string> = { board: "vibe-board" }

/** `right_panel=board/12` → 页签 `vibe-board` + 看板卡片 12。 */
function parseRightPanelParam(raw: string | null): {
  tabId?: string
  boardTaskId: number | null
} {
  const [name, ...rest] = (raw ?? "").split("/").filter(Boolean)
  if (!name) return { boardTaskId: null }
  const taskId = Number(rest[rest.length - 1])
  return {
    tabId: RIGHT_PANEL_TAB_ALIASES[name] ?? name,
    boardTaskId: Number.isFinite(taskId) && taskId > 0 ? taskId : null,
  }
}

export function AppShell() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const [location, navigate] = useLocation()
  const search = useSearch()
  const { tabId: rightPanelTab, boardTaskId: rightPanelBoardTaskId } = useMemo(
    () => parseRightPanelParam(new URLSearchParams(search).get("right_panel")),
    [search],
  )
  // 用户手动点页签 → 写回 URL（replace，保留其它 query），刷新和分享都能回到同一处。
  // 地址必须取浏览器当前值：等待新页面期间展示的还是旧页面，用旧地址拼目标会把用户
  // 刚发起的导航覆盖掉（见 RouteTransition.useLiveLocation）。
  const liveLocation = useLiveLocation()
  const handleManualTabChange = useCallback(
    (tabId: string) => {
      const params = new URLSearchParams(liveLocation.search)
      const alias = Object.entries(RIGHT_PANEL_TAB_ALIASES).find(
        ([, internal]) => internal === tabId,
      )?.[0]
      params.set("right_panel", alias ?? tabId)
      const query = params.toString()
      navigate(query ? `${liveLocation.path}?${query}` : liveLocation.path, { replace: true })
    },
    [liveLocation.path, liveLocation.search, navigate],
  )
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((s) => s.setRightPanelCollapsed)
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const wasCompactScreenRef = useRef(false)
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  // 程序化 collapse/expand（store 默认值、进入会话时的自动布局决策）期间置位，
  // 让 onCollapse/onExpand 能区分"用户拖拽把手"与"代码驱动"——跟 UnifiedShell.tsx
  // 的 isSyncingPanelRef 同一个理由：代码驱动的收起不该被当成用户主动关闭文件区上报，
  // 否则会错误置位 userAdjustedFiles、把 auto-jump 永久关掉。
  const isSyncingRightPanelRef = useRef(false)
  const {
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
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
    isSyncingRightPanelRef.current = true
    if (rightCollapsed) {
      panel.collapse()
    } else {
      panel.expand()
    }
    isSyncingRightPanelRef.current = false
  }, [isCompactScreen, rightCollapsed])

  // 顶栏放在聊天列内部（与聊天正文同宽），让右侧文件区从最顶部起始。
  const chatHeader = (
    <UnifiedHeader
      centerContent={<SessionTitleBar />}
      // ChatRouteBridge 也被方案会话布局复用：统计条只在 /chat/:sessionId 展示。
      trailingContent={showsSiteVisits(location) ? <SiteVisitsBadge /> : null}
      onRightPanelCollapsedChange={handleRightPanelCollapsedChange}
    />
  )

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      sidebarMode={sidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
      onRightPanelCollapsedChange={handleRightPanelCollapsedChange}
    >
      <FixedBrowserPreviewSync />
      {isCompactScreen ? (
        // 窄屏只有一列：顶栏必须常驻，否则没有入口收起文件区。
        <div className="flex h-full min-w-0 flex-col overflow-hidden">
          {chatHeader}
          <div className="min-h-0 flex-1">
            {rightCollapsed ? (
              <CenterPanel />
            ) : (
              <RightPanel
                compactLayout
                workspaceInitialTab={rightPanelTab}
                boardTaskId={rightPanelBoardTaskId}
                onManualTabChange={handleManualTabChange}
              />
            )}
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
          <ResizeHandle
            disabled={rightCollapsed}
            tabIndex={rightCollapsed ? -1 : 0}
            onDragging={setIsRightPanelResizing}
          />
          <Panel
            ref={rightPanelRef}
            id="chat-route-right"
            order={2}
            className={isRightPanelResizing ? undefined : "motion-panel"}
            defaultSize={45}
            minSize={34}
            collapsedSize={0}
            collapsible
            onCollapse={() => {
              setRightPanelCollapsed(true)
              if (!isSyncingRightPanelRef.current) {
                handleRightPanelCollapsedChange(true, "user")
              }
            }}
            onExpand={() => {
              setRightPanelCollapsed(false)
              if (!isSyncingRightPanelRef.current) {
                handleRightPanelCollapsedChange(false, "user")
              }
            }}
          >
            {rightCollapsed ? null : (
              <RightPanel
                compactLayout
                workspaceInitialTab={rightPanelTab}
                boardTaskId={rightPanelBoardTaskId}
                onManualTabChange={handleManualTabChange}
              />
            )}
          </Panel>
        </PanelGroup>
      )}
    </UnifiedShell>
  )
}
