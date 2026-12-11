import type { FocusEvent, ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  ResizablePanel,
  ResizablePanelGroup,
  usePanelRef,
} from "@blade-hq/ui/composites/resizable"
import { PanelSeparator } from "./ResizeHandle"
import { useAgentAppearance } from "@/agent/api/public-config"
import { MobileShell } from "@/components/mobile/MobileShell"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { cn } from "@/lib/utils"
import { PortalContainerProvider } from "@blade-hq/ui/lib/overlay-container"
import { InShellContext } from "./shell-context"
import { UnifiedSidebar } from "./UnifiedSidebar"
import {
  getBrowserLocalStorage,
  readExpandedGroupIds,
  writeExpandedGroupIds,
} from "./sidebar-group-drag"
import { useSidebarPreference } from "./use-sidebar-preference"

const HOVER_PEEK_CLOSE_DELAY_MS = 150

const SIDEBAR_PANEL_ID = "unified-shell-sidebar"
const EXPANDED_DEFAULT_PX = 280

export type SidebarMode = "expanded" | "rail"

interface UnifiedShellProps {
  children: ReactNode
}

export function UnifiedShell({ children }: UnifiedShellProps) {
  const isMobile = useIsMobile()
  const content = <InShellContext.Provider value>{children}</InShellContext.Provider>
  if (isMobile) return <MobileUnifiedShell>{content}</MobileUnifiedShell>
  return <DesktopUnifiedShell>{content}</DesktopUnifiedShell>
}

function MobileUnifiedShell({ children }: { children: ReactNode }) {
  const branding = useAgentAppearance()
  return (
    <MobileShell title={branding.productName} mainLandmark={false}>
      <div className="min-h-0 flex-1">{children}</div>
    </MobileShell>
  )
}

function DesktopUnifiedShell({ children }: UnifiedShellProps) {
  const { sidebarMode, handleSidebarModeChange } = useSidebarPreference()
  const sidebarRef = usePanelRef()
  const canHoverPeek = sidebarMode === "rail"
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const toPercent = (px: number) => `${((px / viewportWidth) * 100).toFixed(4)}%`
  const expandedTarget = toPercent(EXPANDED_DEFAULT_PX)
  const initialExpandedTargetRef = useRef(expandedTarget)
  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  const isSyncingPanelRef = useRef(false)
  const lastCollapsedRef = useRef<boolean | null>(null)
  const [isHoverPeeking, setIsHoverPeeking] = useState(false)
  const [hasHoverPeeked, setHasHoverPeeked] = useState(false)
  const hoverPeekCloseTimeoutRef = useRef<number | null>(null)
  const railBoundaryRef = useRef<HTMLDivElement>(null)
  const hoverPeekOverlayRef = useRef<HTMLDivElement>(null)
  // 悬浮层里打开的 Popover/DropdownMenu（账号菜单、历史会话里每条会话的
  // 操作菜单……）默认 Portal 到 document.body，跟悬浮层自己的 DOM 子树完全
  // 脱钩——鼠标/焦点移进去，在浏览器眼里就是"离开了"悬浮层，会把它自动
  // 收起，弹层内容却不会跟着收，只能晾在原地。用这份 state（而不是只用
  // 上面那个 ref）把悬浮层的 DOM 节点喂给 PortalContainerProvider，让
  // 悬浮层内部触发的弹层落进悬浮层自己的子树里，contains() 判断天然覆盖
  // 住它们，不需要给每一个用到弹层的地方各自维护一份"菜单开着就不许收起"
  // 的状态——用 state 是因为 Context 的值要在这个节点真正挂载后才更新
  // 重渲染，纯 ref 不会触发依赖它的组件重渲染。
  const [hoverPeekOverlayNode, setHoverPeekOverlayNode] = useState<HTMLDivElement | null>(null)
  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() =>
    readExpandedGroupIds(getBrowserLocalStorage()),
  )
  useEffect(() => {
    writeExpandedGroupIds(getBrowserLocalStorage(), expandedGroupIds)
  }, [expandedGroupIds])

  const cancelHoverPeekClose = useCallback(() => {
    if (hoverPeekCloseTimeoutRef.current !== null) {
      window.clearTimeout(hoverPeekCloseTimeoutRef.current)
      hoverPeekCloseTimeoutRef.current = null
    }
  }, [])

  const openHoverPeek = useCallback(() => {
    cancelHoverPeekClose()
    setHasHoverPeeked(true)
    setIsHoverPeeking(true)
  }, [cancelHoverPeekClose])

  const scheduleHoverPeekClose = useCallback(() => {
    cancelHoverPeekClose()
    hoverPeekCloseTimeoutRef.current = window.setTimeout(() => {
      setIsHoverPeeking(false)
    }, HOVER_PEEK_CLOSE_DELAY_MS)
  }, [cancelHoverPeekClose])

  const isWithinHoverPeekBoundary = useCallback((target: EventTarget | null) => {
    if (!(target instanceof Node)) return false
    return Boolean(
      railBoundaryRef.current?.contains(target) || hoverPeekOverlayRef.current?.contains(target),
    )
  }, [])

  const handleShellBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (!canHoverPeek) return
      if (!isWithinHoverPeekBoundary(event.target)) return
      if (event.relatedTarget === null || isWithinHoverPeekBoundary(event.relatedTarget)) return
      scheduleHoverPeekClose()
    },
    [canHoverPeek, isWithinHoverPeekBoundary, scheduleHoverPeekClose],
  )

  useEffect(() => cancelHoverPeekClose, [cancelHoverPeekClose])

  useEffect(() => {
    if (sidebarMode !== "rail") {
      cancelHoverPeekClose()
      setIsHoverPeeking(false)
    }
  }, [sidebarMode, cancelHoverPeekClose])

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", updateViewportWidth)
    return () => window.removeEventListener("resize", updateViewportWidth)
  }, [])

  const setPanelCollapsed = useCallback(
    (collapsed: boolean) => {
      if (collapsed) return
      const panel = sidebarRef.current
      if (!panel?.isCollapsed()) return
      isSyncingPanelRef.current = true
      panel.resize(expandedTarget)
      isSyncingPanelRef.current = false
    },
    [expandedTarget, sidebarRef],
  )

  const toggleSidebar = useCallback(() => {
    setPanelCollapsed(false)
    handleSidebarModeChange("expanded")
  }, [handleSidebarModeChange, setPanelCollapsed])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel?.isCollapsed()) return
    setPanelCollapsed(false)
  }, [setPanelCollapsed, sidebarRef])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel || panel.isCollapsed()) return
    isSyncingPanelRef.current = true
    panel.resize(expandedTarget)
    isSyncingPanelRef.current = false
  }, [expandedTarget, sidebarRef])

  const handleLayoutChange = useCallback(() => {
    const collapsed = sidebarRef.current?.isCollapsed()
    if (collapsed === undefined || collapsed === lastCollapsedRef.current) return
    const isInitialLayout = lastCollapsedRef.current === null
    lastCollapsedRef.current = collapsed
    if (isInitialLayout || isSyncingPanelRef.current) return
    if (collapsed) {
      setPanelCollapsed(false)
      return
    }
    handleSidebarModeChange("expanded")
  }, [handleSidebarModeChange, setPanelCollapsed, sidebarRef])

  const initialDefaultSize = initialExpandedTargetRef.current

  return (
    <div
      className="relative flex h-screen w-full overflow-hidden bg-background text-foreground"
      onBlur={handleShellBlur}
    >
      <ResizablePanelGroup
        orientation="horizontal"
        onLayoutChange={handleLayoutChange}
      >
        <ResizablePanel
          id={SIDEBAR_PANEL_ID}
          panelRef={sidebarRef}
          data-motion-panel={isSidebarResizing ? undefined : "true"}
          style={{ overflow: "hidden" }}
          defaultSize={initialDefaultSize}
          minSize={expandedTarget}
          maxSize={expandedTarget}
          onMouseEnter={canHoverPeek ? openHoverPeek : undefined}
        >
          <div ref={railBoundaryRef} className="h-full">
            <UnifiedSidebar
              mode={sidebarMode}
              onToggleMode={toggleSidebar}
              expandedGroupIds={expandedGroupIds}
              onExpandedGroupIdsChange={setExpandedGroupIds}
            />
          </div>
        </ResizablePanel>
        <PanelSeparator
          disabled
          disableDoubleClick
          className={isHoverPeeking ? "z-30" : "z-50"}
          data-suppress-hover-line={canHoverPeek ? "true" : undefined}
          onDragging={setIsSidebarResizing}
        />
        <ResizablePanel
          id="unified-shell-main"
          style={{ overflow: "hidden" }}
          minSize="40%"
        >
          <div className="flex h-full min-w-0 flex-col">
            <div className="min-h-0 flex-1">{children}</div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
      {canHoverPeek && (
        <div
          ref={(node) => {
            hoverPeekOverlayRef.current = node
            setHoverPeekOverlayNode(node)
          }}
          className={cn(
            "absolute inset-y-0 left-0 z-40 border-r border-sidebar-border bg-sidebar-bg shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          style={{
            width: `${EXPANDED_DEFAULT_PX}px`,
          }}
          onMouseEnter={openHoverPeek}
          onMouseLeave={scheduleHoverPeekClose}
          inert={!isHoverPeeking}
        >
          {hasHoverPeeked && <PortalContainerProvider value={hoverPeekOverlayNode}>
            <UnifiedSidebar
              mode="expanded"
              onToggleMode={toggleSidebar}
              installGlobalShortcuts={false}
              isHoverPeekOverlay
              isVisible={isHoverPeeking}
              expandedGroupIds={expandedGroupIds}
              onExpandedGroupIdsChange={setExpandedGroupIds}
            />
          </PortalContainerProvider>}
        </div>
      )}
    </div>
  )
}
