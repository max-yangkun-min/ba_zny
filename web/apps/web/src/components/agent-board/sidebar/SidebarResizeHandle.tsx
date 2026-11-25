import { useAgentAppearance } from "@/agent/api/public-config"
import { cn } from "@/lib/utils"
import {
  FACTORY_SIDEBAR_COLLAPSED_WIDTH,
  FACTORY_SIDEBAR_DEFAULT_WIDTH,
  FACTORY_SIDEBAR_MAX_WIDTH,
  FACTORY_SIDEBAR_MIN_WIDTH,
  type useSidebarResize,
} from "./use-sidebar-resize"

export function SidebarResizeHandle({
  collapsed,
  onToggle,
  peekOverlayVisible,
  resize,
}: {
  collapsed: boolean
  onToggle: () => void
  peekOverlayVisible: boolean
  resize: ReturnType<typeof useSidebarResize>
}) {
  const { softwareFactoryTitle } = useAgentAppearance()
  const {
    sidebarWidth,
    sidebarResizing,
    resizeSidebar,
    handleResizePointerDown,
    handleResizePointerMove,
    finishSidebarResize,
  } = resize
  return (
    <hr
      aria-label={collapsed ? `拖动展开${softwareFactoryTitle}侧栏` : `调整${softwareFactoryTitle}侧栏宽度`}
      aria-orientation="vertical"
      aria-valuemin={FACTORY_SIDEBAR_COLLAPSED_WIDTH}
      aria-valuemax={FACTORY_SIDEBAR_MAX_WIDTH}
      aria-valuenow={Math.round(collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : sidebarWidth)}
      tabIndex={0}
      onPointerDown={handleResizePointerDown}
      onPointerMove={handleResizePointerMove}
      onPointerUp={finishSidebarResize}
      onPointerCancel={finishSidebarResize}
      onDoubleClick={() => {
        if (collapsed) onToggle()
        resizeSidebar(FACTORY_SIDEBAR_DEFAULT_WIDTH, true)
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
        event.preventDefault()
        const growing = event.key === "ArrowRight"
        if (collapsed) {
          if (growing) onToggle()
          return
        }
        if (!growing && sidebarWidth <= FACTORY_SIDEBAR_MIN_WIDTH) {
          onToggle()
          return
        }
        resizeSidebar(sidebarWidth + (growing ? 16 : -16), true)
      }}
      data-active={sidebarResizing ? "true" : undefined}
      data-suppress-hover-line={peekOverlayVisible ? "true" : undefined}
      className={cn(
        "resize-line-edge absolute -right-1 top-0 h-full w-2 cursor-[ew-resize] border-0 bg-transparent outline-none",
        peekOverlayVisible ? "z-30" : "z-50",
      )}
      style={{ cursor: "ew-resize" }}
      title={collapsed ? "拖动展开侧栏" : "拖动调整侧栏宽度，双击恢复默认"}
    />
  )
}
