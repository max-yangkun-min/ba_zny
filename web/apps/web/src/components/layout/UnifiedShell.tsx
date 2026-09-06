import type { FocusEvent, ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "./ResizeHandle"
import { PanelLeft } from "lucide-react"
import { cn } from "@/lib/utils"
import { useMediaQuery } from "@/hooks/use-media-query"
import { PortalContainerProvider } from "@/lib/portal-container"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedSidebar } from "./UnifiedSidebar"
import {
  getBrowserLocalStorage,
  readExpandedProjectIds,
  writeExpandedProjectIds,
} from "./sidebar-project-drag"

/** 鼠标移开多久后收起悬浮展开的侧栏——留一点余量，避免划过去时手一抖就收了。 */
const HOVER_PEEK_CLOSE_DELAY_MS = 150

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
  const canHoverPeek = sidebarMode === "rail" && !isCompactScreen
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const collapsedSidebarSize = isCompactScreen ? 4 : (68 / viewportWidth) * 100
  // minSize 是百分比，窗口本身很窄时（比如开着 DevTools 分屏）原来固定的 14%
  // 换算出的像素可能不够放下"新建对话"这类导航项的图标+文字+徽标，逐字挤裂
  // 比整行截断还难看（见 UnifiedSidebar 的 @container 截断）。换算成"至少
  // 220px"对应的百分比——注意这里不能再叠一个"至少 14%"的地板：220px 的
  // 意图就是"至少这么多像素"，宽屏上 220px 换算出的百分比本来就会小于
  // 14%，硬叠一个 14% 地板会在超宽屏上把 min 顶到比下面 420px 的 max 还大。
  const desktopSidebarMinSize = (220 / viewportWidth) * 100
  // 展开态的默认宽度和拖拽上限本来是纯百分比（18% / 34%）——在很宽的显示器上
  // 18% 能换算出五六百像素，比实际需要的宽得多，反而不像素级最小值那样"刚好
  // 够放下文字"。default 换算成"280px 对应的百分比"；max 在窄屏上保留原来
  // 34% 的比例上限（不吃掉太多窄屏空间），宽屏上换算成"最多 420px"，两者取
  // 更小值——宽屏不会再被拖到/落到一个夸张的绝对宽度。这个 max 是唯一authoritative
  // 的宽屏上限，下面处理 min>max 交叉时不能反过来拿它兜底，否则 420px 这个
  // 上限本身就被架空了。
  const sidebarDefaultFallback = (280 / viewportWidth) * 100
  const desktopSidebarMaxSize = Math.min(34, (420 / viewportWidth) * 100)
  // 极窄视口（比如移动端 useMediaQuery 还没把 isCompactScreen 更新成 true 之前
  // 的首帧渲染，落进了桌面这两条公式）会出现 min > max 的无解区间——用
  // Math.min 兜底压低 min，让它退让给 max，而不是反过来抬高 max：既避免了
  // 无解区间，又不会在宽屏场景下悄悄把 420px 上限抬没。
  const sidebarMinSize = isCompactScreen
    ? 72
    : Math.min(desktopSidebarMinSize, desktopSidebarMaxSize)
  const sidebarMaxSize = isCompactScreen ? 90 : desktopSidebarMaxSize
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
  // rail 模式下鼠标移上去悬浮展开完整侧栏（覆盖式，不挤压主内容），移开自动收起。
  // 这是纯视觉上的临时展开，不碰 sidebarMode/持久化偏好——用户真正的展开/折叠
  // 选择只通过点击顶部按钮或拖把手到折叠档改变。
  const [isHoverPeeking, setIsHoverPeeking] = useState(false)
  const hoverPeekCloseTimeoutRef = useRef<number | null>(null)
  // rail 和悬浮覆盖层在 DOM 里不相邻（覆盖层排在整个 PanelGroup 之后），判断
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
  // rail 和悬浮覆盖层各挂一份独立的 UnifiedSidebar 实例，"更早"历史分组的
  // 展开状态本来是各自的 useState——用户在真正展开过的侧栏里点开"更早"，
  // 收起再悬浮一下，悬浮层看到的是另一份实例的默认值 false，等于展开进度
  // 悬浮一下就丢了。提到这里统一持有，两份实例共用同一份。
  const [olderExpanded, setOlderExpanded] = useState(false)
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<string>>(() =>
    readExpandedProjectIds(getBrowserLocalStorage()),
  )
  useEffect(() => {
    writeExpandedProjectIds(getBrowserLocalStorage(), expandedProjectIds)
  }, [expandedProjectIds])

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

  // react-resizable-panels 的 imperative expand() 默认只会恢复"这次会话里
  // 它自己记录的、上一次从展开到折叠那一刻的尺寸"——面板一挂载就是折叠态时，
  // 它压根没记录过这个尺寸，expand() 会直接退回 minSize，把用户存的宽度
  // 丢掉。expand(size) 的参数其实就是给这种情况准备的兜底目标尺寸，之前一直
  // 没传，等于放着不用；这里统一传 desktopSidebarExpandedSize，三处 expand()
  // 调用都要传，不能只补一处。
  const expandToPersistedSize = desktopSidebarExpandedSize ?? sidebarDefaultFallback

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
    <div
      className="relative flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
      onBlur={handleShellBlur}
    >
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
                : (initialSidebarExpandedSizeRef.current ?? sidebarDefaultFallback)
          }
          minSize={sidebarMinSize}
          maxSize={sidebarMaxSize}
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
          // 只用鼠标触发，不接 onFocus：悬浮覆盖层排在整个 PanelGroup 之后，
          // 跟 rail 在 DOM 上不相邻，Tab 只会从 rail 直接跳进主内容、永远
          // 不会经过覆盖层——聚焦 rail 就自动展开的话，键盘用户会看到一份
          // "看起来展开了但按 Tab 够不到里面任何控件"的悬浮层，比不展开更
          // 让人困惑。rail 上每个按钮本身不依赖悬浮展开也能直接用 Tab+Enter
          // 操作（历史会话那个入口也一样，是点击开合的普通按钮，不挂在这层
          // 悬浮机制上），键盘用户不需要这个纯视觉预览也能拿到同样的功能。
          onMouseEnter={canHoverPeek ? openHoverPeek : undefined}
        >
          <div ref={railBoundaryRef} className="h-full">
            <UnifiedSidebar
              variant={variant}
              mode={sidebarMode}
              onToggleMode={toggleSidebar}
              olderExpanded={olderExpanded}
              onOlderExpandedChange={setOlderExpanded}
              expandedProjectIds={expandedProjectIds}
              onExpandedProjectIdsChange={setExpandedProjectIds}
            />
          </div>
        </Panel>
        <ResizeHandle
          // 悬浮展开时压到悬浮层（z-40）之下：悬浮层内容优先，把手那条 1px 底线
          // 不再透过悬浮层显示、也不会被隔着悬浮层抓到；代价是折叠态不能靠拖拽
          // 展开，只能点展开按钮。没悬浮时保持 z-50，跟软件工厂那份侧栏一致。
          className={isHoverPeeking ? "z-30" : "z-50"}
          // 悬浮层打开/关闭有过渡动画，这段时间把手可能还露在外面：压掉被动划过
          // 时的高亮线，真正按住拖拽不受影响。
          data-suppress-hover-line={canHoverPeek ? "true" : undefined}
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
      {canHoverPeek && (
        <div
          ref={(node) => {
            hoverPeekOverlayRef.current = node
            setHoverPeekOverlayNode(node)
          }}
          className={cn(
            // 不加阴影：跟真实展开态侧栏一样只靠边框+背景色深浅分层（判据二），
            // 阴影会让它读成"浮在主内容上面的另一层"，这正是要避免的观感——
            // 这里在视觉上应该跟"真的撑开了面板"没有区别，只是实现上仍是覆盖层，
            // 不触发主内容跟着悬停/移开一起重排版。
            //
            // 试过用 width 过渡代替 translateX 滑入（左边缘钉住、右边缘往外长，
            // 更像"原地撑宽"），但这个覆盖层内部固定是 mode="expanded" 的完整
            // 会话列表实例——收起态被硬挤进 68px 时，导航项标签有 @container
            // 阈值兜底会隐藏，会话标题没有同样的兜底，truncate 算出负空间直接
            // 消失不见，图标後面完全空白，比滑入难看得多。挪走屏幕外（原来的
            // translateX 方案）能让它在没悬浮时整个不可见，不会露出挤爆的半成品，
            // 这个问题解决之前先退回原方案。
            "absolute inset-y-0 left-0 z-40 border-r border-sidebar-border bg-sidebar-bg shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          // 跟真实展开态 Panel 用同一对像素锚定的上下限（sidebarMinSize/
          // sidebarMaxSize），不要在这里另起一份纯百分比的 14~34%——否则宽屏
          // 上真实撑开会被 420px 上限收住，悬浮预览却还能到 34%（比如
          // 3840px 视口下能到 691px），悬浮态和真正展开态之间会有一次明显
          // 的跳变。
          style={{
            width: `${Math.min(sidebarMaxSize, Math.max(sidebarMinSize, expandToPersistedSize))}%`,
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
              variant={variant}
              mode="expanded"
              onToggleMode={toggleSidebar}
              installGlobalShortcuts={false}
              isHoverPeekOverlay
              olderExpanded={olderExpanded}
              onOlderExpandedChange={setOlderExpanded}
              expandedProjectIds={expandedProjectIds}
              onExpandedProjectIdsChange={setExpandedProjectIds}
            />
          </PortalContainerProvider>
        </div>
      )}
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
