import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { TurnNavItem } from "../hooks/use-turn-navigation"

/** 展开面板的高度上限（px）：约 14 行，与样式里的 `min(28rem, 60vh)` 一致。 */
const PANEL_MAX_HEIGHT = 448
/** 面板宽度上限（px）：与样式里的 `width: 20rem` 一致。 */
const PANEL_MAX_WIDTH = 320
/** 面板与聊天区上下边留的余量（px）。 */
const PANEL_MARGIN = 16
/** 面板与刻度轨之间的间距（px，对应样式里的 `padding-right: 0.5rem`）。 */
const PANEL_GAP = 8

/** 最近的、会裁剪内容的祖先（`.blade-chat` 就是 `overflow: hidden`）。 */
function clippingAncestor(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== "visible") return node
  }
  return null
}

export interface TurnNavRailProps {
  /** 当前会话全部用户发言的目录；少于两条时不渲染（一条没有导航的意义）。 */
  items: TurnNavItem[]
  /** 正在高亮的那条发言（视口所在轮，或刚定位到的目标）。 */
  activeTurnId: string | null
  /** 正在请求定位的目标；null 表示没有在途定位。 */
  loadingTurnId?: string | null
  /** 定位失败提示。 */
  error?: string | null
  /** 定位失败的那条发言；重试按钮就再点它一次。 */
  failedTurnId?: string | null
  /** 点击/重试某条发言。 */
  onSelectTurn: (entryId: string) => void
}

/**
 * 用户发言的刻度轨：右侧一列刻度，悬停/聚焦展开目录列表。
 *
 * 只负责显示和点击，请求、滚动与高亮全在 `useTurnNavigation` 里——内置 Web 那份
 * rail（apps/web 的 TurnNavRail.tsx）有同样的语义，样式与交互各自实现。
 * 类名走 `blade-turn-nav-*`：宿主没装 Tailwind 时 style.css 提供等效样式。
 */
export function TurnNavRail({
  items,
  activeTurnId,
  loadingTurnId,
  error,
  failedTurnId,
  onSelectTurn,
}: TurnNavRailProps) {
  const [open, setOpen] = useState(false)
  const [hoveredEntryId, setHoveredEntryId] = useState<string | null>(null)
  const markersRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // 刻度轨比可视高度长时，把当前高亮的那条滚进来：否则高亮落在看不见的位置，
  // 看上去像"什么都没选中"。`nearest` 只在需要时才动，不会跟用户的滚动打架。
  // biome-ignore lint/correctness/useExhaustiveDependencies: items 不是 effect 里读的值，而是"刻度重建了"的信号——目录刷新后活动刻度是新的 DOM 节点，必须重新滚进可视区。
  useEffect(() => {
    if (!activeTurnId) return
    const marker = Array.from(
      markersRef.current?.querySelectorAll<HTMLElement>("[data-nav-entry-id]") ?? [],
    ).find((node) => node.dataset.navEntryId === activeTurnId)
    marker?.scrollIntoView({ block: "nearest" })
  }, [activeTurnId, items])

  /**
   * 展开时把面板压进**聊天区**能在它身上露出来的高度里。
   *
   * 面板与刻度轨同心，而刻度轨本身不高、纯 CSS 也拿不到外层高度；聊天区是
   * `overflow: hidden`，面板高过它时下面几行既看不见也滚不到（列表以为自己有完整高度）。
   * 所以要找的是"会裁剪内容的那个祖先"，再按轨中心在两边的余量算出可用高度。
   * （内置 Web 的轨道组件里有同一份实现：`apps/web/.../chat/TurnNavRail.tsx`。）
   */
  const clampPanel = useCallback(() => {
    const list = listRef.current
    const rail = markersRef.current
    const container = clippingAncestor(rail)
    if (!list || !rail || !container) return
    const containerRect = container.getBoundingClientRect()
    const railRect = rail.getBoundingClientRect()
    if (!railRect.height) return
    const center = railRect.top + railRect.height / 2
    // 面板与轨同心：上下各能伸到 center 到裁剪边界的那一段，取小的那侧。
    const available =
      2 * Math.min(center - containerRect.top, containerRect.bottom - center) - PANEL_MARGIN
    list.style.maxHeight =
      available > 0 ? `${Math.round(Math.min(available, PANEL_MAX_HEIGHT))}px` : ""
    // 窄宿主（例如 300px 的侧栏）里 320px 的面板会被聊天区横向裁掉、左边的文字点不到：
    // 宽度同样按外层收一次。可用宽度要减掉刻度轨到容器右边缘的距离、面板自己的间距与左右留白
    // （前两项量出来，不去猜 CSS 里的数值）。
    // 面板挂在刻度轨**左侧**（right: 100%），所以还要减掉轨本身的宽度。
    const railRight = containerRect.right - railRect.right
    const availableWidth =
      container.clientWidth - railRight - railRect.width - PANEL_GAP - PANEL_MARGIN
    list.style.maxWidth =
      availableWidth > 0 ? `${Math.round(Math.min(availableWidth, PANEL_MAX_WIDTH))}px` : ""
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: items 只是"目录变了，重新量一次"的信号。
  useLayoutEffect(() => {
    if (!open) return
    clampPanel()
  }, [open, items, clampPanel])

  // 展开期间外层缩小（窗口缩放、周边布局变化）要重新量：内联的 max-height 会盖住 CSS 那条
  // 响应式上限，不重算就又会超出去被裁掉，而且列表以为自己有完整高度、滚都滚不到。
  useEffect(() => {
    if (!open) return
    const container = clippingAncestor(markersRef.current)
    if (!container || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => clampPanel())
    observer.observe(container)
    return () => observer.disconnect()
  }, [open, clampPanel])

  if (items.length < 2) return null

  return (
    <nav
      aria-label="消息导航"
      className="blade-turn-nav"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        setOpen(false)
        setHoveredEntryId(null)
      }}
      // 触屏没有 hover：聚焦（点刻度）也要能展开完整目录，否则后面的发言选不到。
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        // 焦点从刻度移到展开后的目录按钮上时不能关：按钮会被卸载，点选就落空了。
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setOpen(false)
        setHoveredEntryId(null)
      }}
    >
      <div ref={markersRef} className="blade-turn-nav-markers">
        {/* 上下两个 auto margin 的 spacer 在条数不足封顶时把刻度组垂直居中，
            超出封顶时自动归零、刻度组贴顶可滚动。 */}
        <span aria-hidden className="blade-turn-nav-spacer-top" />
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            data-nav-entry-id={item.id}
            data-active={item.id === activeTurnId ? "true" : undefined}
            data-hovered={item.id === hoveredEntryId ? "true" : undefined}
            aria-current={item.id === activeTurnId ? "true" : undefined}
            title={item.title || "无文字发言"}
            className="blade-turn-nav-tick"
            onClick={() => onSelectTurn(item.id)}
            onMouseEnter={() => setHoveredEntryId(item.id)}
          >
            <span aria-hidden />
          </button>
        ))}
        <span aria-hidden className="blade-turn-nav-spacer-bottom" />
      </div>
      {/* 定位的进度与失败必须不展开也看得见：面板只在悬停/聚焦时出现，
          把提示关在里面等于点了没反应。 */}
      {error ? (
        <div className="blade-turn-nav-status" role="alert">
          <span>{error}</span>
          {failedTurnId ? (
            <button type="button" onClick={() => onSelectTurn(failedTurnId)}>
              重试
            </button>
          ) : null}
        </div>
      ) : loadingTurnId ? (
        <output className="blade-turn-nav-status">正在定位到这条发言…</output>
      ) : null}
      {open ? (
        // pr 让刻度与列表之间的空隙也算悬停区域，鼠标横穿时面板不会关闭。
        <div className="blade-turn-nav-panel">
          <div ref={listRef} className="blade-turn-nav-list">
            {items.map((item, index) => (
              <button
                key={item.id}
                type="button"
                data-nav-entry-id={item.id}
                data-active={item.id === activeTurnId ? "true" : undefined}
                data-hovered={item.id === hoveredEntryId ? "true" : undefined}
                className="blade-turn-nav-item"
                onClick={() => onSelectTurn(item.id)}
                onMouseEnter={() => setHoveredEntryId(item.id)}
              >
                {item.title || `第 ${index + 1} 条发言`}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </nav>
  )
}
