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
