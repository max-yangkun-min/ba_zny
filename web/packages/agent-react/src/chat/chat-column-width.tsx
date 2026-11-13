import { type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { cn } from "../lib/utils"

export const CHAT_COLUMN_WIDTH_STORAGE_KEY = "blade-ui:chat-column-width"
export const DEFAULT_CHAT_COLUMN_WIDTH = 780
export const MIN_CHAT_COLUMN_WIDTH = 640
export const MAX_CHAT_COLUMN_WIDTH = 1200
const GUTTER_CLEARANCE_PX = 72

export function clampChatColumnWidth(width: number, containerWidth?: number | null): number {
  const numeric = Number.isFinite(width) ? Math.round(width) : DEFAULT_CHAT_COLUMN_WIDTH
  const dynamicMax =
    typeof containerWidth === "number" && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.max(MIN_CHAT_COLUMN_WIDTH, Math.min(MAX_CHAT_COLUMN_WIDTH, Math.floor(containerWidth - GUTTER_CLEARANCE_PX)))
      : MAX_CHAT_COLUMN_WIDTH
  return Math.min(dynamicMax, Math.max(MIN_CHAT_COLUMN_WIDTH, numeric))
}

function readStoredWidth(): number {
  if (typeof window === "undefined") return DEFAULT_CHAT_COLUMN_WIDTH
  try {
    const raw = window.localStorage.getItem(CHAT_COLUMN_WIDTH_STORAGE_KEY)
    if (!raw) return DEFAULT_CHAT_COLUMN_WIDTH
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) ? clampChatColumnWidth(parsed) : DEFAULT_CHAT_COLUMN_WIDTH
  } catch {
    return DEFAULT_CHAT_COLUMN_WIDTH
  }
}

let currentWidth: number | null = null
const listeners = new Set<() => void>()

function emitChange() {
  for (const listener of listeners) listener()
}

export function getChatColumnWidth(): number {
  if (currentWidth === null) {
    currentWidth = readStoredWidth()
  }
  return currentWidth
}

export function setChatColumnWidth(nextWidth: number, containerWidth?: number | null): number {
  const clamped = clampChatColumnWidth(nextWidth, containerWidth)
  if (clamped === getChatColumnWidth()) return clamped
  currentWidth = clamped
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(CHAT_COLUMN_WIDTH_STORAGE_KEY, String(clamped))
    } catch {
      // Ignore storage quota / private mode failures
    }
  }
  emitChange()
  return clamped
}

export function resetChatColumnWidth(): number {
  return setChatColumnWidth(DEFAULT_CHAT_COLUMN_WIDTH)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const noopSubscribe = () => () => {}
const getDefaultChatColumnWidth = () => DEFAULT_CHAT_COLUMN_WIDTH

export function useChatColumnWidth(enabled = true): {
  width: number
  setWidth: (next: number, containerWidth?: number | null) => number
  resetWidth: () => number
} {
  const width = useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getChatColumnWidth : getDefaultChatColumnWidth,
    getDefaultChatColumnWidth,
  )
  return {
    width,
    setWidth: setChatColumnWidth,
    resetWidth: resetChatColumnWidth,
  }
}

export function ChatColumnResizeRails({
  containerRef,
  effectiveWidth,
  onWidthChange,
  onReset,
}: {
  containerRef: RefObject<HTMLElement | null>
  effectiveWidth: number
  onWidthChange: (nextWidth: number, containerWidth: number | null) => void
  onReset: () => void
}) {
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null)
  const leftIndicatorRef = useRef<HTMLSpanElement | null>(null)
  const rightIndicatorRef = useRef<HTMLSpanElement | null>(null)
  const dragStateRef = useRef<{
    side: "left" | "right"
    startX: number
    startWidth: number
    prevUserSelect: string
  } | null>(null)

  const syncIndicatorPosition = useCallback(
    (side: "left" | "right", clientY: number, target: HTMLElement) => {
      const indicator = side === "left" ? leftIndicatorRef.current : rightIndicatorRef.current
      if (!indicator) return
      const rect = target.getBoundingClientRect()
      const relative = Math.max(36, Math.min(rect.height - 36, clientY - rect.top))
      indicator.style.transform = `translateY(${Math.round(relative - 36)}px)`
    },
    [],
  )

  const centerIndicatorForKeyboard = useCallback(
    (side: "left" | "right", target: HTMLElement) => {
      const indicator = side === "left" ? leftIndicatorRef.current : rightIndicatorRef.current
      if (!indicator) return
      const rect = target.getBoundingClientRect()
      indicator.style.transform = `translateY(${Math.max(0, Math.round(rect.height / 2 - 36))}px)`
    },
    [],
  )

  const forwardWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      const root = containerRef.current
      if (!root) return
      const scroller = root.querySelector<HTMLElement>('[part="messages-scroll"]')
      if (scroller) {
        scroller.scrollTop += event.deltaY
      }
    },
    [containerRef],
  )

  const renderRail = (side: "left" | "right") => {
    const isDragging = draggingSide === side
    const offsetStyle =
      side === "left"
        ? { left: `calc(50% - ${Math.round(effectiveWidth / 2)}px - 22px)` }
        : { left: `calc(50% + ${Math.round(effectiveWidth / 2)}px + 10px)` }

    return (
      <div
        key={side}
        role="slider"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-valuemin={MIN_CHAT_COLUMN_WIDTH}
        aria-valuemax={MAX_CHAT_COLUMN_WIDTH}
        aria-valuenow={Math.round(effectiveWidth)}
        aria-label={side === "left" ? "拖动左侧调整对话宽度" : "拖动右侧调整对话宽度"}
        data-testid={`chat-column-resize-${side}`}
        title="左右拖动调整对话宽度，双击恢复默认"
        style={offsetStyle}
        onDoubleClick={() => onReset()}
        onKeyDown={(event) => {
          const containerW = containerRef.current?.clientWidth ?? null
          const step = event.shiftKey ? 64 : 24
          if (event.key === "ArrowLeft") {
            event.preventDefault()
            onWidthChange(effectiveWidth + (side === "left" ? step : -step), containerW)
          } else if (event.key === "ArrowRight") {
            event.preventDefault()
            onWidthChange(effectiveWidth + (side === "right" ? step : -step), containerW)
          } else if (event.key === "Enter" || event.key === "0") {
            event.preventDefault()
            onReset()
          }
        }}
        onFocus={(event) => centerIndicatorForKeyboard(side, event.currentTarget)}
        onWheel={forwardWheel}
        onPointerEnter={(event) => syncIndicatorPosition(side, event.clientY, event.currentTarget)}
        onPointerMove={(event) => {
          syncIndicatorPosition(side, event.clientY, event.currentTarget)
          const active = dragStateRef.current
          if (!active || active.side !== side) return
          const delta = (event.clientX - active.startX) * (side === "right" ? 2 : -2)
          const containerW = containerRef.current?.clientWidth ?? null
          onWidthChange(active.startWidth + delta, containerW)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          const prevUserSelect = typeof document !== "undefined" ? document.body.style.userSelect : ""
          if (typeof document !== "undefined") {
            document.body.style.userSelect = "none"
          }
          dragStateRef.current = {
            side,
            startX: event.clientX,
            startWidth: effectiveWidth,
            prevUserSelect,
          }
          setDraggingSide(side)
          syncIndicatorPosition(side, event.clientY, event.currentTarget)
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerUp={(event) => {
          const active = dragStateRef.current
          if (!active) return
          if (typeof document !== "undefined") {
            document.body.style.userSelect = active.prevUserSelect
          }
          dragStateRef.current = null
          setDraggingSide(null)
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId)
          }
        }}
        onPointerCancel={() => {
          const active = dragStateRef.current
          if (active && typeof document !== "undefined") {
            document.body.style.userSelect = active.prevUserSelect
          }
          dragStateRef.current = null
          setDraggingSide(null)
        }}
        className={cn(
          "group/rail pointer-events-auto absolute inset-y-4 z-20 hidden w-3 cursor-col-resize select-none touch-none items-start justify-center lg:flex",
        )}
      >
        <span
          ref={side === "left" ? leftIndicatorRef : rightIndicatorRef}
          aria-hidden="true"
          style={{ transform: "translateY(-9999px)" }}
          className={cn(
            "pointer-events-none h-[72px] w-[2px] rounded-full bg-gradient-to-b from-transparent via-[hsl(var(--foreground)/0.16)] to-transparent opacity-0 transition-opacity duration-150 group-hover/rail:opacity-100 group-focus-visible/rail:opacity-100",
            isDragging && "w-[3px] via-[hsl(var(--foreground)/0.3)] opacity-100",
          )}
        />
      </div>
    )
  }

  return (
    <div aria-hidden={false} className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {renderRail("left")}
      {renderRail("right")}
    </div>
  )
}

export function useObservedContainerWidth(
  ref: RefObject<HTMLElement | null>,
  enabled = true,
): number | null {
  const [containerWidth, setContainerWidth] = useState<number | null>(null)

  useEffect(() => {
    if (!enabled) {
      setContainerWidth(null)
      return
    }
    const element = ref.current
    if (!element || typeof ResizeObserver === "undefined") return
    const update = () => setContainerWidth(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [enabled, ref])

  return enabled ? containerWidth : null
}
