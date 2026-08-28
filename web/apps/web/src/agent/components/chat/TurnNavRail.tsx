import { useCallback, useEffect, useRef, useState } from "react"
import { cn } from "../../lib/utils"

export interface TurnNavItem {
  id: string
  title: string
}

interface TurnNavRailProps {
  items: TurnNavItem[]
  activeTurnId: string | null
  onSelectTurn: (turnId: string) => void
}

/** 纵向刻度轨封顶高度 max-h-80（320px），约容纳 20 条、由 max-h-80 与刻度高共同决定。
 *  上下边缘自动滚动的触发区（各占刻度轨高度的比例）。 */
const EDGE_ZONE = 0.3
/** 区内基础速度（px/帧，60fps≈42px/s）：进区就滚，不变的死区。 */
const SPEED_PER_FRAME = 0.7
/** 速度向目标收敛的线性加速度上限（px/帧/帧）；约 0.75s 从静止升到基础速，起步更绵。 */
const ACCEL_PER_FRAME = 0.018
/** 贴边时相对基础速的额外加成，越贴边略微更快。 */
const EDGE_BOOST = 0.4

export function TurnNavRail({
  items,
  activeTurnId,
  onSelectTurn,
}: TurnNavRailProps) {
  /** 悬停在哪个导航刻度上，联动列表里的对应行加背景。 */
  const [hoveredTurnId, setHoveredTurnId] = useState<string | null>(null)
  /** 鼠标进入导航区（刻度或列表）时展示完整发言列表。 */
  const [panelOpen, setPanelOpen] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)
  /** 可滚动的刻度轨容器，鼠标靠近上下边缘时自动滚动它。 */
  const markerRef = useRef<HTMLDivElement | null>(null)
  /** 每次鼠标移动更新的纵向相对位置（0 顶 … 1 底）。 */
  const edgeRatioRef = useRef(0.5)
  /** 当前滚动速度（px/帧，正值=向下、负值=向上）。 */
  const velocityRef = useRef(0)
  const rafRef = useRef<number | null>(null)

  // 悬停刻度变化时，把列表里的对应行滚进可视区（列表超长可滚动）。
  useEffect(() => {
    if (!panelOpen || hoveredTurnId == null) return
    const list = listRef.current
    if (!list) return
    const row = Array.from(list.querySelectorAll<HTMLElement>("[data-turn-id]")).find(
      (el) => el.dataset.turnId === hoveredTurnId,
    )
    row?.scrollIntoView({ block: "nearest" })
  }, [panelOpen, hoveredTurnId])

  // 当前视口所在轮次的刻度保持可见：除非贴着首尾（夹在边缘），否则把活动刻度
  // 滚到刻度轨垂直中间，让“正在看哪一轮”一目了然。
  useEffect(() => {
    const rail = markerRef.current
    if (!rail || !activeTurnId) return
    // 用 dataset 比对而非 CSS.escape，兼容 jsdom / 无 CSS API 的环境。
    const activeEl = Array.from(rail.querySelectorAll<HTMLElement>("[data-nav-id]")).find(
      (el) => el.dataset.navId === activeTurnId,
    )
    if (!activeEl) return
    const railHeight = rail.clientHeight
    const maxScroll = Math.max(0, rail.scrollHeight - railHeight)
    const railRect = rail.getBoundingClientRect()
    const elRect = activeEl.getBoundingClientRect()
    const elTop = elRect.top - railRect.top + rail.scrollTop
    const elHeight = elRect.height
    const target = Math.min(Math.max(0, elTop - (railHeight - elHeight) / 2), maxScroll)
    if (Math.abs(rail.scrollTop - target) > 1) {
      rail.scrollTo({ top: target, behavior: "auto" })
    }
  }, [activeTurnId])

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    velocityRef.current = 0
    edgeRatioRef.current = 0.5
  }, [])

  /** 每帧按鼠标所在区驱动速度：区内给非零基础速度（进区就滚），以线性加速度
   *  收敛（清晰的慢→快加速），越贴边略快；出区则以同加速度减速停止。 */
  const tick = useCallback(() => {
    const el = markerRef.current
    if (el) {
      const ratio = edgeRatioRef.current
      const inTop = ratio < EDGE_ZONE
      const inBottom = ratio > 1 - EDGE_ZONE
      // depth：0=区外沿，1=贴边。
      const depth = inTop
        ? 1 - Math.min(1, Math.max(0, ratio)) / EDGE_ZONE
        : inBottom
          ? (Math.min(1, Math.max(0, ratio)) - (1 - EDGE_ZONE)) / EDGE_ZONE
          : 0
      // 带符号目标：负=向上、正=向下；区内恒有基础速，贴边再加成。
      const active = inTop || inBottom
      const target = active ? (inTop ? -1 : 1) * SPEED_PER_FRAME * (1 + depth * EDGE_BOOST) : 0
      // 线性加速度收敛（不是指数追赶）。
      velocityRef.current += Math.max(-ACCEL_PER_FRAME, Math.min(ACCEL_PER_FRAME, target - velocityRef.current))
      if (el.scrollHeight > el.clientHeight) {
        const maxTop = el.scrollHeight - el.clientHeight
        el.scrollTop += velocityRef.current
        // 顶/底到头时清掉继续向外的速度，避免一直推挤；反向速度保留，可顺滑回头。
        if (el.scrollTop <= 0) {
          el.scrollTop = 0
          if (velocityRef.current < 0) velocityRef.current = 0
        } else if (el.scrollTop >= maxTop) {
          el.scrollTop = maxTop
          if (velocityRef.current > 0) velocityRef.current = 0
        }
      } else {
        velocityRef.current = 0
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [])

  const startAutoScroll = useCallback(() => {
    stopAutoScroll()
    rafRef.current = requestAnimationFrame(tick)
  }, [stopAutoScroll, tick])

  const handleMarkerMouseMove = useCallback((event: React.MouseEvent) => {
    const el = markerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    edgeRatioRef.current = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
  }, [])

  // 卸载时兜底清理动画循环。
  useEffect(
    () => () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    },
    [],
  )

  if (items.length < 2) {
    return null
  }

  return (
    <nav
      aria-label="回合导航"
      // z-30 压过流式状态卡（StickyStatusBar z-20），否则发言列表会被它挡住。
      // 垂直居中定位，刻度轨在页面中间开始累积。
      className="absolute right-2 top-1/2 z-30 hidden -translate-y-1/2 md:block"
      onMouseEnter={() => setPanelOpen(true)}
      onMouseLeave={() => {
        stopAutoScroll()
        setPanelOpen(false)
        setHoveredTurnId(null)
      }}
    >
      <div className="flex flex-col items-end">
        <div
          ref={markerRef}
          onMouseEnter={startAutoScroll}
          onMouseMove={handleMarkerMouseMove}
          onMouseLeave={stopAutoScroll}
          className={cn(
            "flex max-h-80 flex-col overflow-y-hidden py-1.5 pr-1.5",
          )}
          // 首尾渐变淡出，配合自动滚动视觉更柔和。
          style={{
            WebkitMaskImage:
              "linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)",
            maskImage:
              "linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)",
          }}
        >
          {/* 上下两个 spacer 的 auto margin 在条数不足封顶时把刻度组垂直居中，
              超出封顶时自动归零、刻度组贴顶可滚动，规避 flex 居中后溢出无法滚顶的坑。 */}
          <span aria-hidden className="mt-auto shrink-0" />
          {items.map((item) => {
            const isActive = item.id === activeTurnId

            return (
              <button
                key={item.id}
                type="button"
                data-nav-id={item.id}
                onClick={() => onSelectTurn(item.id)}
                onMouseEnter={() => setHoveredTurnId(item.id)}
                aria-current={isActive ? "true" : undefined}
                className="flex h-3.5 shrink-0 items-center"
              >
                <span
                  className={cn(
                    "block rounded-full transition-colors",
                    isActive
                      ? "h-1 w-5 bg-[hsl(var(--foreground))]"
                      : cn(
                          "h-0.5 w-3 bg-[hsl(var(--muted-foreground)/0.35)]",
                          item.id === hoveredTurnId &&
                            "h-1 w-5 bg-[hsl(var(--muted-foreground)/0.7)]",
                        ),
                  )}
                />
              </button>
            )
          })}
          <span aria-hidden className="mb-auto shrink-0" />
        </div>
        {panelOpen ? (
          // pr-2 让刻度与列表之间的空隙也算悬停区域，鼠标横穿时面板不会关闭。
          <div className="absolute right-full top-0 pr-2">
            <div
              ref={listRef}
              // 高度随条数增长，上限约 14 行（14 × 2rem），超出后列表内滚动。
              className="flex max-h-[28rem] w-80 flex-col overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-[var(--swf-shadow-overlay)]"
            >
              {items.map((item, index) => {
                const isActive = item.id === activeTurnId
                const isHovered = item.id === hoveredTurnId

                return (
                  <button
                    key={item.id}
                    type="button"
                    data-turn-id={item.id}
                    onClick={() => onSelectTurn(item.id)}
                    onMouseEnter={() => setHoveredTurnId(item.id)}
                    className={cn(
                      "shrink-0 truncate px-3 py-1.5 text-left text-xs text-[hsl(var(--popover-foreground))] transition-colors",
                      isHovered
                        ? "bg-[hsl(var(--accent))]"
                        : isActive
                          ? "bg-[hsl(var(--accent)/0.5)]"
                          : "hover:bg-[hsl(var(--accent))]",
                    )}
                  >
                    {item.title || `第 ${index + 1} 轮`}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>
    </nav>
  )
}
