import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { cn } from "../lib/utils"
import type { TurnNavItem } from "../hooks/use-turn-navigation"

interface TurnNavRailProps {
  items: TurnNavItem[]
  activeTurnId: string | null
  onSelectTurn: (turnId: string) => void
  loadingTurnId?: string | null
  error?: string | null
  failedTurnId?: string | null
}

const PANEL_MAX_HEIGHT = 448
const PANEL_MARGIN = 16

function clippingAncestor(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== "visible") return node
  }
  return null
}

const EDGE_ZONE = 0.3
const SPEED_PER_FRAME = 0.7
const ACCEL_PER_FRAME = 0.018
const EDGE_BOOST = 0.4

export function TurnNavRail({
  items,
  activeTurnId,
  onSelectTurn,
  loadingTurnId = null,
  error = null,
  failedTurnId = null,
}: TurnNavRailProps) {
  const [hoveredTurnId, setHoveredTurnId] = useState<string | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)

  const markerRef = useRef<HTMLDivElement | null>(null)
  const edgeRatioRef = useRef(0.5)
  const velocityRef = useRef(0)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    if (!panelOpen || hoveredTurnId == null) return
    const list = listRef.current
    if (!list) return
    const row = Array.from(list.querySelectorAll<HTMLElement>("[data-turn-id]")).find(
      (el) => el.dataset.turnId === hoveredTurnId,
    )
    row?.scrollIntoView({ block: "nearest" })
  }, [panelOpen, hoveredTurnId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: items 不是 effect 里读的值，而是"目录变了"的信号——全量目录异步到位时活动刻度会被挤到视口外，必须重新居中。（agent-react 那份轨道组件同样依赖这两个值。）
  useEffect(() => {
    const rail = markerRef.current
    if (!rail || !activeTurnId) return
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
  }, [activeTurnId, items])

  const clampPanel = useCallback(() => {
    const list = listRef.current
    const rail = markerRef.current
    const container = clippingAncestor(rail)
    if (!list || !container || !rail) return
    const containerRect = container.getBoundingClientRect()
    const railRect = rail.getBoundingClientRect()
    if (!railRect.height) return
    const center = railRect.top + railRect.height / 2
    const available =
      2 * Math.min(center - containerRect.top, containerRect.bottom - center) - PANEL_MARGIN
    list.style.maxHeight =
      available > 0 ? `${Math.round(Math.min(available, PANEL_MAX_HEIGHT))}px` : ""
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: items 只是"目录变了，重新量一次"的信号。
  useLayoutEffect(() => {
    if (!panelOpen) return
    clampPanel()
  }, [panelOpen, items, clampPanel])

  useEffect(() => {
    if (!panelOpen) return
    const container = clippingAncestor(markerRef.current)
    if (!container || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => clampPanel())
    observer.observe(container)
    return () => observer.disconnect()
  }, [panelOpen, clampPanel])

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    velocityRef.current = 0
    edgeRatioRef.current = 0.5
  }, [])

  const tick = useCallback(() => {
    const el = markerRef.current
    if (el) {
      const ratio = edgeRatioRef.current
      const inTop = ratio < EDGE_ZONE
      const inBottom = ratio > 1 - EDGE_ZONE
      const depth = inTop
        ? 1 - Math.min(1, Math.max(0, ratio)) / EDGE_ZONE
        : inBottom
          ? (Math.min(1, Math.max(0, ratio)) - (1 - EDGE_ZONE)) / EDGE_ZONE
          : 0
      const active = inTop || inBottom
      const target = active ? (inTop ? -1 : 1) * SPEED_PER_FRAME * (1 + depth * EDGE_BOOST) : 0
      velocityRef.current += Math.max(-ACCEL_PER_FRAME, Math.min(ACCEL_PER_FRAME, target - velocityRef.current))
      if (el.scrollHeight > el.clientHeight) {
        const maxTop = el.scrollHeight - el.clientHeight
        el.scrollTop += velocityRef.current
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
      className="absolute right-2 top-1/2 z-30 hidden -translate-y-1/2 md:block"
      onMouseEnter={() => setPanelOpen(true)}
      onFocus={() => setPanelOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPanelOpen(false)
      }}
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
          style={{
            WebkitMaskImage:
              "linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)",
            maskImage:
              "linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)",
          }}
        >
          <span aria-hidden className="mt-auto shrink-0" />
          {items.map((item, index) => {
            const isActive = item.id === activeTurnId

            return (
              <button
                key={item.id}
                type="button"
                data-nav-id={item.id}
                onClick={() => onSelectTurn(item.id)}
                onMouseEnter={() => setHoveredTurnId(item.id)}
                aria-current={isActive ? "true" : undefined}
                aria-label={item.title || `第 ${index + 1} 轮`}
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
        {error ? (
          <div
            role="alert"
            className="absolute right-full top-1/2 mr-2 flex -translate-y-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2.5 py-1 text-xs text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
          >
            <span>{error}</span>
            {failedTurnId ? (
              <button
                type="button"
                className="cursor-pointer text-[hsl(var(--primary))] underline"
                onClick={() => onSelectTurn(failedTurnId)}
              >
                重试
              </button>
            ) : null}
          </div>
        ) : loadingTurnId ? (
          <output className="absolute right-full top-1/2 mr-2 -translate-y-1/2 whitespace-nowrap rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2.5 py-1 text-xs text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]">
            正在定位到这条发言…
          </output>
        ) : null}
        {panelOpen ? (
          <div className="absolute right-full top-1/2 -translate-y-1/2 pr-2">
            <div
              ref={listRef}
              className="flex max-h-[min(28rem,60vh)] w-80 flex-col overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-[var(--swf-shadow-overlay)]"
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
