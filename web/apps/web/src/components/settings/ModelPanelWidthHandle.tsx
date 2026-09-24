import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react"
import {
  clampModelPanelWidth,
  DEFAULT_PANEL_WIDTHS,
  type ResizablePanel,
} from "./model-config-logic"

/**
 * 模型目录与检查器两栏的拖拽宽度。两栏是随断点改变列数的 CSS Grid（窄屏时把手隐藏），
 * 所以宽度自己维护，不走 Resizable。
 */
export function useModelPanelWidths(compactAtAdmin: boolean) {
  const [panelWidths, setPanelWidths] = useState(DEFAULT_PANEL_WIDTHS)
  const [resizingPanel, setResizingPanel] = useState<ResizablePanel | null>(null)
  const panelResizeCleanupRef = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      panelResizeCleanupRef.current?.()
    },
    [],
  )

  const setPanelWidth = (panel: ResizablePanel, width: number) => {
    setPanelWidths((current) => ({
      ...current,
      [panel]: clampModelPanelWidth(panel, width),
    }))
  }

  const beginPanelResize = (
    panel: ResizablePanel,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (window.innerWidth <= (compactAtAdmin ? 1360 : 1120)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    panelResizeCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = panelWidths[panel]
    const direction = panel === "catalog" ? 1 : -1
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = "ew-resize"
    document.body.style.userSelect = "none"
    setResizingPanel(panel)
    // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
    setPanelResizeDragging(true)

    const handlePointerMove = (pointerEvent: PointerEvent) => {
      setPanelWidth(panel, startWidth + (pointerEvent.clientX - startX) * direction)
    }
    const cleanup = () => {
      window.removeEventListener("pointermove", handlePointerMove)
      window.removeEventListener("pointerup", cleanup)
      window.removeEventListener("pointercancel", cleanup)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setResizingPanel(null)
      panelResizeCleanupRef.current = null
      setPanelResizeDragging(false)
    }
    panelResizeCleanupRef.current = cleanup
    window.addEventListener("pointermove", handlePointerMove)
    window.addEventListener("pointerup", cleanup)
    window.addEventListener("pointercancel", cleanup)
  }

  const handlePanelResizeKey = (
    panel: ResizablePanel,
    event: KeyboardEvent<HTMLDivElement>,
  ) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    const physicalDelta = event.key === "ArrowRight" ? 20 : -20
    const widthDelta = panel === "catalog" ? physicalDelta : -physicalDelta
    setPanelWidth(panel, panelWidths[panel] + widthDelta)
  }

  return { panelWidths, resizingPanel, beginPanelResize, handlePanelResizeKey }
}

/** 两栏之间的拖拽把手：拖动与方向键都由上面的 hook 处理，接入全站拖拽遮罩。 */
export function PanelWidthHandle({
  label,
  active,
  onPointerDown,
  onKeyDown,
  compactAtAdmin,
}: {
  label: string
  active: boolean
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  compactAtAdmin?: boolean
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="拖动调整宽度；也可使用左右方向键"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      data-active={active ? "true" : undefined}
      style={{ cursor: "ew-resize" }}
      className={`resize-line-edge z-10 border-0 bg-transparent p-0 outline-none ${compactAtAdmin ? "max-[1360px]:hidden" : "max-[1120px]:hidden"}`}
    />
  )
}
