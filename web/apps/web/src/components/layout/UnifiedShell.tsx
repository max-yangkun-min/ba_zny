import type { FocusEvent, ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type Layout,
  type LayoutChangedMeta,
  ResizablePanel,
  ResizablePanelGroup,
  usePanelRef,
} from "@blade-hq/ui/composites/resizable"
import { PanelSeparator } from "./ResizeHandle"
import { PanelLeft } from "lucide-react"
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

/** 鼠标移开多久后收起悬浮展开的侧栏——留一点余量，避免划过去时手一抖就收了。 */
const HOVER_PEEK_CLOSE_DELAY_MS = 150

const SIDEBAR_PANEL_ID = "unified-shell-sidebar"
/** 图标栏（rail）宽度。 */
const RAIL_WIDTH_PX = 68
/**
 * 展开态至少这么宽：窗口本身很窄时（比如开着 DevTools 分屏）也要放得下"新建对话"这类
 * 导航项的图标+文字+徽标，逐字挤裂比整行截断还难看（见 UnifiedSidebar 的 @container 截断）。
 */
const EXPANDED_MIN_PX = 220
/** 用户没拖过宽度时的展开宽度：刚好放下文字，宽屏上不会像纯百分比那样落到五六百像素。 */
const EXPANDED_DEFAULT_PX = 280
/** 宽屏上的拖拽上限；窄屏上另有「不超过视口 34%」的比例上限，两者取更小值。 */
const EXPANDED_MAX_PX = 420
const EXPANDED_MAX_RATIO = 0.34

export type SidebarMode = "expanded" | "rail"

/**
 * 侧栏展开/图标栏状态跟哪份偏好走：
 * - `session`（聊天页）：实时 `sidebarMode`——聊天页在 768–1359px 放不下三栏时会把它
 *   临时收成 rail（不置位 userAdjustedSidebar），外壳要跟着这个临时值走。
 * - `page`（其余页面）：桌面宽度用 `desktopSidebarMode`（用户真实选的那个值），不继承
 *   聊天页的临时收起——这些页面没有文件区，没有"放不下就收起"的理由；窄屏仍用实时
 *   `sidebarMode`，因为窄屏抽屉会把它置成 rail，受控值不跟着变的话展开按钮永远不出现，
 *   侧栏塌成一条不可用的窄缝。
 */
export type SidebarPolicy = "session" | "page"

interface UnifiedShellProps {
  sidebarPolicy: SidebarPolicy
  children: ReactNode
}

/**
 * 全站左侧栏外壳：侧栏 + 主区两栏、rail 悬浮展开、窄屏抽屉按钮。
 *
 * 由路由外层的 `ShellFrame` 常驻渲染（切页、切会话都不重挂载侧栏）；布局类型要等会话
 * 详情返回才知道的 `/sol/.../sess/...` 默认布局自己套一层。侧栏偏好（展开/图标栏、
 * 拖拽宽度）从 ui-store 读写，不由页面传入，所以不管挂在哪一层都是同一份偏好。
 */
export function UnifiedShell({ sidebarPolicy, children }: UnifiedShellProps) {
  const {
    isCompactScreen,
    sidebarMode: liveSidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()
  const sidebarMode =
    sidebarPolicy === "session" || isCompactScreen ? liveSidebarMode : desktopSidebarMode
  const sidebarRef = usePanelRef()
  const canHoverPeek = sidebarMode === "rail" && !isCompactScreen
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  // 宽屏上限 420px；窄屏保留原来 34% 的比例上限（不吃掉太多窄屏空间）。这是唯一的
  // 宽屏上限，极窄视口（比如移动端 isCompactScreen 还没更新成 true 的首帧）出现
  // min > max 时让 min 退让给 max，而不是抬高 max——否则 420px 上限本身就被架空了。
  const expandedMaxPx = Math.min(EXPANDED_MAX_RATIO * viewportWidth, EXPANDED_MAX_PX)
  const expandedMinPx = Math.min(EXPANDED_MIN_PX, expandedMaxPx)
  // 展开宽度以百分比落盘（与旧版偏好兼容）；没拖过时用 280px。
  const expandedTargetPx =
    desktopSidebarExpandedSize !== undefined
      ? (desktopSidebarExpandedSize / 100) * viewportWidth
      : EXPANDED_DEFAULT_PX
  // 尺寸一律按视口宽度换算成百分比、保留 3 位有效数字交给分栏，与旧版 v2 的取整一致
  // （它把 flex-grow 写成 toPrecision(3)）：直接给像素或更高精度时，侧栏宽度会差出不到 1px，
  // 但侧栏边线与整个主区都会挪一个像素列。
  const toPercent = (px: number) => `${Number(((px / viewportWidth) * 100).toPrecision(3))}%`
  const expandedTarget =
    desktopSidebarExpandedSize !== undefined
      ? `${desktopSidebarExpandedSize}%`
      : toPercent(EXPANDED_DEFAULT_PX)
  // defaultSize 只在挂载那一刻生效：用挂载时的模式算初始宽度，让首帧直接落在正确状态，
  // 不需要再靠下面的同步 effect 事后 collapse()/resize() 纠正（否则首帧后会有一次可见的
  // 收起/展开动效）。
  const initialSidebarModeRef = useRef(sidebarMode)
  const initialExpandedTargetRef = useRef(expandedTarget)
  const wasCompactScreenRef = useRef(false)
  // 拖拽把手调整宽度时关掉过渡，否则拖拽会有拖影延迟；折叠/展开（点按钮、代码驱动）
  // 才需要平滑过渡。
  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  // 代码驱动的 collapse()/resize() 期间置位：库在这些调用里同步回调 onLayoutChange，
  // 据此区分"用户拖拽把手收到折叠档"与"代码驱动"，代码驱动的不当成用户选择上报。
  const isSyncingPanelRef = useRef(false)
  // null = 分栏挂载后还没回调过；第一次回调要按挂载时的模式上报一次（见 handleLayoutChange）。
  const lastCollapsedRef = useRef<boolean | null>(null)
  // rail 模式下鼠标移上去悬浮展开完整侧栏（覆盖式，不挤压主内容），移开自动收起。
  // 这是纯视觉上的临时展开，不碰 sidebarMode/持久化偏好——用户真正的展开/折叠
  // 选择只通过点击顶部按钮或拖把手到折叠档改变。
  const [isHoverPeeking, setIsHoverPeeking] = useState(false)
  const hoverPeekCloseTimeoutRef = useRef<number | null>(null)
  // rail 和悬浮覆盖层在 DOM 里不相邻（覆盖层排在整个分栏之后），判断
  // "焦点是不是真的离开了 rail+覆盖层这整块区域"不能各自挂在 rail、覆盖层
  // 自己身上，得在包住两者的外层容器上用这两个 ref 统一判断，见下面
  // handleShellBlur。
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

  // 聚焦不再触发展开（见下面 rail Panel 那处的说明）；这里只处理反向的
  // "焦点离开就收起"——已经用鼠标悬浮展开之后，如果键盘 Tab 把焦点带去了
  // 别处（哪怕鼠标还停在原地没动），也该跟着收起。用外层容器统一接
  // onBlur、靠 relatedTarget 判断焦点真正落到了哪，而不是在 rail、覆盖层
  // 上分别挂——那样会漏掉"焦点从 rail 直接跳进主内容、从没进过覆盖层"
  // 这种冒泡路径。
  const handleShellBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (!canHoverPeek) return
      // 失焦的元素在这块区域内、且焦点接下来要去的地方不在这块区域内，才是
      // 真的"焦点离开了 rail+覆盖层"——relatedTarget 为 null（比如切到别的
      // 窗口/标签页）时不当成离开处理，避免切窗口回来发现悬浮层已经收起。
      if (!isWithinHoverPeekBoundary(event.target)) return
      if (event.relatedTarget === null || isWithinHoverPeekBoundary(event.relatedTarget)) return
      scheduleHoverPeekClose()
    },
    [canHoverPeek, isWithinHoverPeekBoundary, scheduleHoverPeekClose],
  )

  useEffect(() => cancelHoverPeekClose, [cancelHoverPeekClose])

  // 离开 rail 模式（真正展开了）或进了窄屏（抽屉式侧栏，不适用悬浮展开）时，
  // 悬浮态跟着失效——不然真正展开之后，之前还没触发关闭定时器的悬浮态会
  // 残留，鼠标一移开又触发一次多余的收起。
  useEffect(() => {
    if (sidebarMode !== "rail" || isCompactScreen) {
      cancelHoverPeekClose()
      setIsHoverPeeking(false)
    }
  }, [sidebarMode, isCompactScreen, cancelHoverPeekClose])

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", updateViewportWidth)
    return () => window.removeEventListener("resize", updateViewportWidth)
  }, [])

  // 代码驱动的折叠/展开。展开不用库的 expand()：它只恢复"这次挂载里自己记下的、上一次
  // 从展开到折叠那一刻的尺寸"，面板一挂载就是折叠态时它没记录过，会直接退回 minSize，
  // 把用户存的宽度丢掉。统一 resize 到落盘宽度（库会按上下限夹住）。
  const setPanelCollapsed = useCallback(
    (collapsed: boolean) => {
      const panel = sidebarRef.current
      if (!panel) return
      isSyncingPanelRef.current = true
      if (collapsed) {
        panel.collapse()
      } else if (panel.isCollapsed()) {
        panel.resize(expandedTarget)
      }
      isSyncingPanelRef.current = false
    },
    [expandedTarget, sidebarRef],
  )

  const toggleSidebar = useCallback(() => {
    const panel = sidebarRef.current
    if (!panel) return
    const nextMode: SidebarMode = panel.isCollapsed() ? "expanded" : "rail"
    setPanelCollapsed(nextMode === "rail")
    handleSidebarModeChange(nextMode, "user")
  }, [handleSidebarModeChange, setPanelCollapsed, sidebarRef])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    if (sidebarMode === "rail" && !panel.isCollapsed()) {
      setPanelCollapsed(true)
    } else if (sidebarMode === "expanded" && panel.isCollapsed()) {
      setPanelCollapsed(false)
    }
  }, [sidebarMode, setPanelCollapsed, sidebarRef])

  useEffect(() => {
    if (!sidebarRef.current) return
    if (isCompactScreen) {
      setPanelCollapsed(true)
      handleSidebarModeChange("rail", "system")
    } else if (wasCompactScreenRef.current) {
      // 离开窄屏按用户在桌面宽度下的偏好恢复；desktopSidebarMode 放在 store 里，
      // 撑得过外壳在窄屏期间的卸载重挂载。
      const restoreExpanded = desktopSidebarMode === "expanded"
      setPanelCollapsed(!restoreExpanded)
      handleSidebarModeChange(restoreExpanded ? "expanded" : "rail", "system")
    }
    wasCompactScreenRef.current = isCompactScreen
  }, [desktopSidebarMode, handleSidebarModeChange, isCompactScreen, setPanelCollapsed, sidebarRef])

  // 用户把把手拖到折叠档（或从折叠档拖出来）：通知偏好，否则展开态侧栏被挤进图标栏宽度。
  //
  // 分栏挂载时库会先回调一次初始布局，这一次按「用户的选择」上报挂载时的模式——与旧版
  // （react-resizable-panels v2 在挂载时以初始开合态回调 onExpand/onCollapse）一致：桌面宽度下
  // 侧栏显示出来的模式就算用户选择，聊天页窄屏时不再为文件区自动收起侧栏。
  const handleLayoutChange = useCallback(() => {
    const collapsed = sidebarRef.current?.isCollapsed()
    if (collapsed === undefined || collapsed === lastCollapsedRef.current) return
    const isInitialLayout = lastCollapsedRef.current === null
    lastCollapsedRef.current = collapsed
    if (!isInitialLayout && isSyncingPanelRef.current) return
    handleSidebarModeChange(collapsed ? "rail" : "expanded", "user")
  }, [handleSidebarModeChange, sidebarRef])

  // 用户拖拽松开或用键盘调整宽度后落盘展开宽度；折叠档的宽度是图标栏宽度，不是用户选的。
  const handleLayoutChanged = useCallback(
    (layout: Layout, meta: LayoutChangedMeta) => {
      if (!meta.isUserInteraction || isCompactScreen) return
      if (sidebarRef.current?.isCollapsed()) return
      const size = layout[SIDEBAR_PANEL_ID]
      if (size !== undefined) handleSidebarExpandedSizeChange(size)
    },
    [handleSidebarExpandedSizeChange, isCompactScreen, sidebarRef],
  )

  const initialDefaultSize = isCompactScreen
    ? "82%"
    : initialSidebarModeRef.current === "rail"
      ? toPercent(RAIL_WIDTH_PX)
      : initialExpandedTargetRef.current

  return (
    <div
      className="relative flex h-screen w-full overflow-hidden bg-background text-foreground"
      onBlur={handleShellBlur}
    >
      {/* 不做库自带的布局持久化：侧栏展开/收起与宽度已经由 ui-store（blade-sidebar-pref
          落盘）统一管理，再来一份互不知情的持久化，两边不一致时首帧会先落在旧宽度，再被
          同步 effect 纠正过去，出现一次可见的收起/展开动效。 */}
      <ResizablePanelGroup
        orientation="horizontal"
        onLayoutChange={handleLayoutChange}
        onLayoutChanged={handleLayoutChanged}
      >
        <ResizablePanel
          id={SIDEBAR_PANEL_ID}
          panelRef={sidebarRef}
          data-motion-panel={isSidebarResizing ? undefined : "true"}
          style={{ overflow: "hidden" }}
          defaultSize={initialDefaultSize}
          minSize={isCompactScreen ? "72%" : toPercent(expandedMinPx)}
          maxSize={isCompactScreen ? "90%" : toPercent(expandedMaxPx)}
          collapsedSize={isCompactScreen ? "4%" : toPercent(RAIL_WIDTH_PX)}
          collapsible
          // 只用鼠标触发，不接 onFocus：悬浮覆盖层排在整个分栏之后，跟 rail 在 DOM 上
          // 不相邻，Tab 只会从 rail 直接跳进主内容、永远不会经过覆盖层——聚焦 rail 就
          // 自动展开的话，键盘用户会看到一份"看起来展开了但按 Tab 够不到里面任何控件"
          // 的悬浮层，比不展开更让人困惑。rail 上每个按钮本身不依赖悬浮展开也能直接用
          // Tab+Enter 操作，键盘用户不需要这个纯视觉预览也能拿到同样的功能。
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
          disableDoubleClick
          // 悬浮展开时压到悬浮层（z-40）之下：悬浮层内容优先，把手那条 1px 底线
          // 不再透过悬浮层显示、也不会被隔着悬浮层抓到；代价是折叠态不能靠拖拽
          // 展开，只能点展开按钮。没悬浮时保持 z-50，跟软件工厂那份侧栏一致。
          className={isHoverPeeking ? "z-30" : "z-50"}
          // 悬浮层打开/关闭有过渡动画，这段时间把手可能还露在外面：压掉被动划过
          // 时的高亮线，真正按住拖拽不受影响。
          data-suppress-hover-line={canHoverPeek ? "true" : undefined}
          onDragging={setIsSidebarResizing}
        />
        <ResizablePanel
          id="unified-shell-main"
          style={{ overflow: "hidden" }}
          minSize={isCompactScreen ? "10%" : "40%"}
        >
          <div className="flex h-full min-w-0 flex-col">
            <div className="min-h-0 flex-1">
              <InShellContext.Provider value>{children}</InShellContext.Provider>
            </div>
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
            // 不加阴影：跟真实展开态侧栏一样只靠边框+背景色深浅分层，阴影会让它读成
            // "浮在主内容上面的另一层"，这正是要避免的观感——这里在视觉上应该跟"真的
            // 撑开了面板"没有区别，只是实现上仍是覆盖层，不触发主内容跟着悬停/移开一起
            // 重排版。
            //
            // 试过用 width 过渡代替 translateX 滑入（左边缘钉住、右边缘往外长，更像
            // "原地撑宽"），但这个覆盖层内部固定是 mode="expanded" 的完整会话列表实例——
            // 收起态被硬挤进 68px 时，导航项标签有 @container 阈值兜底会隐藏，会话标题
            // 没有同样的兜底，truncate 算出负空间直接消失不见，图标后面完全空白，比滑入
            // 难看得多。挪走屏幕外能让它在没悬浮时整个不可见，不会露出挤爆的半成品。
            "absolute inset-y-0 left-0 z-40 border-r border-sidebar-border bg-sidebar-bg shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          // 跟真实展开态 Panel 用同一对像素上下限，不另起一份——否则宽屏上真实撑开会被
          // 420px 上限收住，悬浮预览却能更宽，悬浮态和真正展开态之间会有一次明显的跳变。
          style={{
            width: `${Math.min(expandedMaxPx, Math.max(expandedMinPx, expandedTargetPx))}px`,
          }}
          onMouseEnter={openHoverPeek}
          onMouseLeave={scheduleHoverPeekClose}
          // 收起态才把悬浮覆盖层挂进无障碍树——没在悬浮时它是屏幕外的第二份
          // 侧栏，pointer-events-none 只挡鼠标，屏幕阅读器的虚拟导航还是会
          // 遍历到它；inert 才能同时把它从可达性树和 Tab 顺序里摘掉。
          inert={!isHoverPeeking}
        >
          <PortalContainerProvider value={hoverPeekOverlayNode}>
            <UnifiedSidebar
              mode="expanded"
              onToggleMode={toggleSidebar}
              installGlobalShortcuts={false}
              isHoverPeekOverlay
              isVisible={isHoverPeeking}
              expandedGroupIds={expandedGroupIds}
              onExpandedGroupIdsChange={setExpandedGroupIds}
            />
          </PortalContainerProvider>
        </div>
      )}
      {isCompactScreen && sidebarMode === "rail" && (
        <button
          type="button"
          className="fixed left-3 top-3 z-40 grid h-9 w-9 place-items-center rounded-full border border-border bg-card/95 text-muted-foreground shadow-[var(--swf-shadow-overlay)] backdrop-blur transition-colors hover:bg-accent hover:text-foreground"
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
