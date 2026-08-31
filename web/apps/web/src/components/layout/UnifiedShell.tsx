import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "./ResizeHandle"
import { PanelLeft } from "lucide-react"
import { useMediaQuery } from "@/hooks/use-media-query"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedSidebar } from "./UnifiedSidebar"

interface UnifiedShellProps {
  variant: "home" | "inner"
  showHeader?: boolean
  headerCenter?: ReactNode
  sidebarMode?: SidebarMode
  /**
   * 离开窄屏时应该恢复到的桌面态模式；受控场景（AppShell）应该始终传——它有
   * 跨会话保留的持久化偏好，比这个组件内部 desktopSidebarWasCollapsedRef 那份
   * "进窄屏前那一刻"的临时记忆更可靠：组件在窄屏期间发生一次卸载重挂载（比如
   * 切会话），内部记忆会跟着清零重新从当下（还是窄屏强制收起）的状态记起，
   * 离开窄屏后就恢复不回去了。不传则退回内部记忆的方案（非受控场景，如
   * HomePage，不会有这种跨会话重挂载的问题）。
   */
  desktopSidebarMode?: SidebarMode
  /** 展开态下用户上次拖拽把手定的宽度（百分比）；不传则用组件自带的默认宽度。 */
  desktopSidebarExpandedSize?: number
  onSidebarModeChange?: (mode: SidebarMode, source: "user" | "system") => void
  /** 拖拽把手松开、且面板处于展开态时上报最终宽度，用于持久化。 */
  onSidebarExpandedSizeChange?: (size: number) => void
  onRightPanelCollapsedChange?: (collapsed: boolean, source: "user" | "system") => void
  children: ReactNode
}

export type SidebarMode = "expanded" | "rail"

export function UnifiedShell({
  variant,
  showHeader = true,
  headerCenter,
  sidebarMode: controlledSidebarMode,
  desktopSidebarMode,
  desktopSidebarExpandedSize,
  onSidebarModeChange,
  onSidebarExpandedSizeChange,
  onRightPanelCollapsedChange,
  children,
}: UnifiedShellProps) {
  const sidebarRef = useRef<ImperativePanelHandle>(null)
  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>("expanded")
  const sidebarMode = controlledSidebarMode ?? internalSidebarMode
  const sidebarCollapsed = sidebarMode === "rail"
  const isCompactScreen = useMediaQuery("(max-width: 767px)")
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const collapsedSidebarSize = isCompactScreen ? 4 : (68 / viewportWidth) * 100
  // Panel 的 defaultSize 只在挂载那一刻生效，之后改这个 prop 不会重新触发布局——
  // 所以只需要挂载时那一次的 sidebarMode，不需要跟着后续变化更新。用它算出
  // 挂载时该用哪个初始宽度，让首帧直接落在正确状态，不需要再靠下面的同步
  // effect 事后调用 panel.collapse()/expand() 去纠正，也就不会在首帧之后出现
  // 一次可见的收起/展开动效。
  const initialSidebarModeRef = useRef(sidebarMode)
  const initialSidebarExpandedSizeRef = useRef(desktopSidebarExpandedSize)
  const wasCompactScreenRef = useRef(false)
  const desktopSidebarWasCollapsedRef = useRef(false)
  // 拖拽把手调整宽度时关掉过渡，否则拖拽会有拖影延迟；折叠/展开（点按钮、代码驱动）
  // 才需要平滑过渡。
  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  // 程序化 collapse/expand（模式同步、窄屏适配）期间置位，
  // 让 onCollapse/onExpand 能区分"用户拖拽把手"与"代码驱动"。
  const isSyncingPanelRef = useRef(false)

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", updateViewportWidth)
    return () => window.removeEventListener("resize", updateViewportWidth)
  }, [])

  // react-resizable-panels 的 imperative expand() 默认只会恢复"这次会话里
  // 它自己记录的、上一次从展开到折叠那一刻的尺寸"——面板一挂载就是折叠态时，
  // 它压根没记录过这个尺寸，expand() 会直接退回 minSize，把用户存的宽度
  // 丢掉。expand(size) 的参数其实就是给这种情况准备的兜底目标尺寸，之前一直
  // 没传，等于放着不用；这里统一传 desktopSidebarExpandedSize，三处 expand()
  // 调用都要传，不能只补一处。
  const expandToPersistedSize = desktopSidebarExpandedSize ?? 18

  const toggleSidebar = useCallback(() => {
    const panel = sidebarRef.current
    if (!panel) return
    const nextMode: SidebarMode = panel.isCollapsed() ? "expanded" : "rail"
    isSyncingPanelRef.current = true
    if (panel.isCollapsed()) {
      panel.expand(expandToPersistedSize)
    } else {
      panel.collapse()
    }
    isSyncingPanelRef.current = false
    if (controlledSidebarMode === undefined) {
      setInternalSidebarMode(nextMode)
    }
    onSidebarModeChange?.(nextMode, "user")
  }, [controlledSidebarMode, expandToPersistedSize, onSidebarModeChange])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    isSyncingPanelRef.current = true
    if (sidebarMode === "rail" && !panel.isCollapsed()) {
      panel.collapse()
    } else if (sidebarMode === "expanded" && panel.isCollapsed()) {
      panel.expand(expandToPersistedSize)
    }
    isSyncingPanelRef.current = false
  }, [sidebarMode, expandToPersistedSize])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    isSyncingPanelRef.current = true
    if (isCompactScreen) {
      if (!wasCompactScreenRef.current) {
        desktopSidebarWasCollapsedRef.current = panel.isCollapsed()
      }
      panel.collapse()
      if (controlledSidebarMode === undefined) {
        setInternalSidebarMode("rail")
      }
      onSidebarModeChange?.("rail", "system")
    } else if (wasCompactScreenRef.current) {
      // 传了 desktopSidebarMode（受控场景）就以它为准——比这个组件内部的
      // desktopSidebarWasCollapsedRef 可靠，那份记忆撑不过组件在窄屏期间
      // 卸载重挂载。没传（非受控场景）才退回内部记忆的方案。
      const restoreExpanded =
        desktopSidebarMode !== undefined
          ? desktopSidebarMode === "expanded"
          : !desktopSidebarWasCollapsedRef.current
      if (restoreExpanded) {
        panel.expand(expandToPersistedSize)
      } else {
        panel.collapse()
      }
      const restoredMode: SidebarMode = restoreExpanded ? "expanded" : "rail"
      if (controlledSidebarMode === undefined) {
        setInternalSidebarMode(restoredMode)
      }
      onSidebarModeChange?.(restoredMode, "system")
    }
    isSyncingPanelRef.current = false
    wasCompactScreenRef.current = isCompactScreen
  }, [controlledSidebarMode, desktopSidebarMode, expandToPersistedSize, isCompactScreen, onSidebarModeChange])

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {/* 不用 autoSaveId：侧栏展开/收起已经由 sidebarMode（受控时来自 AppShell 的
          desktopSidebarMode + blade-sidebar-pref 落盘）统一管理，react-resizable-panels
          自带的这份布局快照是另一套互不知情的持久化，两边不一致时首帧会先落在
          autoSaveId 记的旧宽度，再被下面的同步 effect 纠正过去，出现一次可见的
          收起/展开动效——保留一个权威来源就没有这个问题。 */}
      <PanelGroup direction="horizontal">
        <Panel
          id="unified-shell-sidebar"
          order={1}
          ref={sidebarRef}
          className={isSidebarResizing ? undefined : "motion-panel"}
          defaultSize={
            isCompactScreen
              ? 82
              : initialSidebarModeRef.current === "rail"
                ? collapsedSidebarSize
                : (initialSidebarExpandedSizeRef.current ?? 18)
          }
          minSize={isCompactScreen ? 72 : 14}
          maxSize={isCompactScreen ? 90 : 34}
          collapsedSize={collapsedSidebarSize}
          collapsible
          onCollapse={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("rail")
            }
            // 用户拖拽把手把面板收到折叠档：通知受控方，否则展开态侧栏被挤进图标栏宽度。
            if (!isSyncingPanelRef.current) {
              onSidebarModeChange?.("rail", "user")
            }
          }}
          onExpand={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("expanded")
            }
            if (!isSyncingPanelRef.current) {
              onSidebarModeChange?.("expanded", "user")
            }
          }}
          onResize={(size, prevSize) => {
            // 拖把手用 onDragging 在松开那一刻单独上报（避免拖拽过程中连续写盘）；
            // 这里补键盘调整宽度的那条路——聚焦把手用方向键调整不会进入 onDragging
            // 的拖拽态，只有这个回调能收到，每次按键只触发一次，不需要额外节流。
            // isSyncingPanelRef 挡掉代码自己驱动的 collapse/expand；prevSize
            // undefined 挡掉挂载时的初次布局结算，不是用户动的，不当成偏好写盘。
            if (isSidebarResizing || isSyncingPanelRef.current || isCompactScreen) return
            if (prevSize === undefined) return
            const panel = sidebarRef.current
            if (!panel || panel.isCollapsed()) return
            onSidebarExpandedSizeChange?.(size)
          }}
        >
          <UnifiedSidebar variant={variant} mode={sidebarMode} onToggleMode={toggleSidebar} />
        </Panel>
        <ResizeHandle
          onDragging={(dragging) => {
            setIsSidebarResizing(dragging)
            if (dragging || isCompactScreen) return
            const panel = sidebarRef.current
            if (!panel || panel.isCollapsed()) return
            // 拖拽把手松开、且落在展开档时上报最终宽度，交给调用方持久化；折叠档
            // 的宽度是 collapsedSidebarSize 算出来的，不是用户选的，不用上报。
            onSidebarExpandedSizeChange?.(panel.getSize())
          }}
        />
        <Panel id="unified-shell-main" order={2} minSize={isCompactScreen ? 10 : 40}>
          <div className="flex h-full flex-col min-w-0">
            {showHeader && (
              <UnifiedHeader
                centerContent={headerCenter}
                onRightPanelCollapsedChange={onRightPanelCollapsedChange}
              />
            )}
            <div className="flex-1 min-h-0">{children}</div>
          </div>
        </Panel>
      </PanelGroup>
      {isCompactScreen && sidebarCollapsed && (
        <button
          type="button"
          className="fixed left-3 top-3 z-40 grid h-9 w-9 place-items-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))]/95 text-[hsl(var(--muted-foreground))] shadow-[var(--swf-shadow-overlay)] backdrop-blur transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="展开左侧栏"
          aria-label="展开左侧栏"
          onClick={toggleSidebar}
        >
          <PanelLeft size={18} />
        </button>
      )}
    </div>
  )
}
