import { useConfigStore } from "@/stores/config-store"
import { useMediaQuery } from "@/hooks/use-media-query"
import { showsSiteVisits } from "@/lib/site-visits"
import {
  type PreviewTarget,
  useSessionState,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useLocation, useSearch } from "wouter"
import {
  type Layout,
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
  usePanelRef,
} from "@blade-hq/ui/composites/resizable"
import { PanelSeparator, safeLayoutStorage } from "./ResizeHandle"
import { useLiveLocation } from "./RouteTransition"
import { CenterPanel } from "./CenterPanel"
import { RightPanel } from "./RightPanel"
import { SessionTitleBar } from "./SessionTitleBar"
import { SiteVisitsBadge } from "./SiteVisitsBadge"
import { UnifiedHeader } from "./UnifiedHeader"

const FIXED_BROWSER_PREVIEW_KEY = "__fixed_browser_preview__"
const CENTER_PANEL_ID = "chat-route-center"
const RIGHT_PANEL_ID = "chat-route-right"
const RIGHT_PANEL_DEFAULT_PERCENT = 45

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
  const messages = useSessionState(activeSessionId, (state) => state.messages)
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
  const rightPanelRef = usePanelRef()
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  // 程序化 collapse/expand（ui-store 里的开合变化）期间置位，让折叠态变化能区分
  // "用户拖拽把手"与"代码驱动"——跟 UnifiedShell.tsx 的 isSyncingPanelRef 同一个理由：
  // 代码驱动的收起不该被当成用户主动关闭文件区上报，否则会把 auto-jump 永久关掉。
  const isSyncingRightPanelRef = useRef(false)
  // null = 分栏挂载后还没回调过；第一次回调是初始布局，不是用户操作（见 handleLayoutChange）。
  const lastRightCollapsedRef = useRef<boolean | null>(null)
  // 本次挂载里文件区最近一次展开时的宽度（百分比），重新展开时恢复它。
  const lastRightExpandedSizeRef = useRef<number | null>(null)
  // 聊天列与文件区的宽度只记用户拖出来的值；开合由 ui-store 的 rightPanelCollapsed 决定，
  // 挂载时按它选初始布局：收起就从收起态挂载，展开且记过宽度就用记下的宽度。
  const { defaultLayout: savedLayout, onLayoutChanged } = useDefaultLayout({
    id: "chat-route-main",
    onlySaveAfterUserInteractions: true,
    storage: safeLayoutStorage,
  })
  // 分栏每次挂载（首次进入、从窄屏回到宽屏）都按当时的开合重算；窄屏时分栏不渲染。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在分栏重新挂载时重算，开合变化由下面的 effect 驱动
  const initialLayout = useMemo(() => {
    if (rightCollapsed) return { [CENTER_PANEL_ID]: 100, [RIGHT_PANEL_ID]: 0 }
    return savedLayout && (savedLayout[RIGHT_PANEL_ID] ?? 0) > 0 ? savedLayout : undefined
  }, [isCompactScreen])
  const forceAutoJumpOffForCollapse = useUiStore((s) => s.forceAutoJumpOffForCollapse)
  const restoreAutoJumpIfForcedOff = useUiStore((s) => s.restoreAutoJumpIfForcedOff)
  // 用户手动开合文件区（顶栏按钮、拖把手）：收起时记住用户当下的「自动打开文件」选择再
  // 强制关闭，避免隐藏面板期间产物事件抢焦点；展开时只有它确实是被这次收起强制关掉的才
  // 恢复，不是的话（比如用户在设置里显式关掉）不碰它。
  const handleRightPanelCollapsedChange = useCallback(
    (collapsed: boolean, source: "user" | "system") => {
      if (source !== "user") return
      if (collapsed) forceAutoJumpOffForCollapse()
      else restoreAutoJumpIfForcedOff()
    },
    [forceAutoJumpOffForCollapse, restoreAutoJumpIfForcedOff],
  )

  useEffect(() => {
    if (isCompactScreen && !wasCompactScreenRef.current) {
      setRightPanelCollapsed(true)
      // 分栏卸载了，回到宽屏重新挂载时的第一次布局回调又是「初始布局」。
      lastRightCollapsedRef.current = null
    }
    wasCompactScreenRef.current = isCompactScreen
  }, [isCompactScreen, setRightPanelCollapsed])

  // biome-ignore lint/correctness/useExhaustiveDependencies: savedLayout 是挂载时读的一份存档，只作展开宽度的兜底
  useLayoutEffect(() => {
    if (isCompactScreen) return
    const panel = rightPanelRef.current
    if (!panel) return
    isSyncingRightPanelRef.current = true
    if (rightCollapsed) {
      panel.collapse()
    } else if (panel.isCollapsed()) {
      // 不用 expand()：它只恢复这个分栏实例自己记下的上次宽度，从收起态挂载时没有记录，
      // 会退回最小宽度。依次用本次展开过的宽度、记住的宽度、默认 45%。
      const size =
        lastRightExpandedSizeRef.current ?? savedLayout?.[RIGHT_PANEL_ID] ?? RIGHT_PANEL_DEFAULT_PERCENT
      panel.resize(`${size > 0 ? size : RIGHT_PANEL_DEFAULT_PERCENT}%`)
    }
    isSyncingRightPanelRef.current = false
  }, [isCompactScreen, rightCollapsed, rightPanelRef])

  // 用户把把手拖到折叠档（或从折叠档拖出来）：库在拖拽中同步回调，代码驱动的
  // collapse()/expand() 由 isSyncingRightPanelRef 挡掉；分栏挂载时的第一次回调是初始布局，
  // 也不算用户操作。
  const handleLayoutChange = useCallback((layout: Layout) => {
    const rightSize = layout[RIGHT_PANEL_ID]
    if (rightSize !== undefined && rightSize > 0) lastRightExpandedSizeRef.current = rightSize
    const collapsed = rightPanelRef.current?.isCollapsed()
    if (collapsed === undefined || collapsed === lastRightCollapsedRef.current) return
    const isInitialLayout = lastRightCollapsedRef.current === null
    lastRightCollapsedRef.current = collapsed
    setRightPanelCollapsed(collapsed)
    if (!isInitialLayout && !isSyncingRightPanelRef.current) {
      handleRightPanelCollapsedChange(collapsed, "user")
    }
  }, [handleRightPanelCollapsedChange, rightPanelRef, setRightPanelCollapsed])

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
    // 左侧栏外壳由路由外层的 ShellFrame（或方案会话的 DefaultLayout）常驻渲染。
    <>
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
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          defaultLayout={initialLayout}
          onLayoutChange={handleLayoutChange}
          onLayoutChanged={onLayoutChanged}
        >
          <ResizablePanel
            id={CENTER_PANEL_ID}
            style={{ overflow: "hidden" }}
            defaultSize="55%"
            minSize="35%"
          >
            <div className="flex h-full min-h-0 flex-col">
              {chatHeader}
              <div className="min-h-0 flex-1">
                <CenterPanel />
              </div>
            </div>
          </ResizablePanel>
          <PanelSeparator
            disableDoubleClick
            disabled={rightCollapsed}
            onDragging={setIsRightPanelResizing}
          />
          <ResizablePanel
            panelRef={rightPanelRef}
            id={RIGHT_PANEL_ID}
            data-motion-panel={isRightPanelResizing ? undefined : "true"}
            style={{ overflow: "hidden" }}
            defaultSize={`${RIGHT_PANEL_DEFAULT_PERCENT}%`}
            minSize="34%"
            collapsedSize={0}
            collapsible
          >
            {rightCollapsed ? null : (
              <RightPanel
                compactLayout
                workspaceInitialTab={rightPanelTab}
                boardTaskId={rightPanelBoardTaskId}
                onManualTabChange={handleManualTabChange}
              />
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </>
  )
}
