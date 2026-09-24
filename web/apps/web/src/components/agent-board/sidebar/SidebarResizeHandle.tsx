import { cn } from "@/lib/utils"
import {
  FACTORY_SIDEBAR_COLLAPSED_WIDTH,
  FACTORY_SIDEBAR_DEFAULT_WIDTH,
  FACTORY_SIDEBAR_MAX_WIDTH,
  FACTORY_SIDEBAR_MIN_WIDTH,
  type useSidebarResize,
} from "./use-sidebar-resize"

/**
 * 侧栏右缘的宽度把手。折叠态也保留，这样细长条能直接拖开，不用先找到展开按钮；悬浮
 * 覆盖层不渲染它（调用方判断）——它强制 collapsed=false 渲染，拖过阈值/按方向键会走到
 * onToggle，那个调用触达的是真实状态，会把悬浮"钉"成真的展开。
 * 收窄实例自己这份把手不在悬浮态隐藏（隐藏了又会重新挡不到，见 z-50 那处说明），只在悬浮态
 * 压掉它 hover 才出的那条高亮线（data-suppress-hover-line）：这条线本来只该在收窄边缘出现，
 * 悬浮展开时它会凭空贯穿一整块连续的宽面板；压掉的只是被动划过时的视觉提示，真正按住拖
 * （data-active）时不受影响。
 */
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
      aria-label={collapsed ? "拖动展开软件工厂侧栏" : "调整软件工厂侧栏宽度"}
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
      // 全站拖拽遮罩由 use-sidebar-resize 在按下/松开时成对调用 setPanelResizeDragging
      data-active={sidebarResizing ? "true" : undefined}
      // 悬浮层正显示着时压掉 hover 才出的那条高亮线（见上面的说明；对应
      // CSS 在 app.css 的 resize-line-edge 规则旁边），不影响实际拖拽——
      // data-active 走的是独立判断，真按住拖的时候这个属性管不到它。
      data-suppress-hover-line={peekOverlayVisible ? "true" : undefined}
      // 悬浮展开时压到悬浮覆盖层（z-40）之下，覆盖层内容优先能被点到；
      // 代价是折叠态不能靠拖拽展开，只能双击或点展开按钮。之前固定 z-50
      // 高于覆盖层，悬浮层里贴着这条窄边的内容会被误点成把手（用户反馈）。
      className={cn(
        "resize-line-edge absolute -right-1 top-0 h-full w-2 cursor-[ew-resize] border-0 bg-transparent outline-none",
        peekOverlayVisible ? "z-30" : "z-50",
      )}
      style={{ cursor: "ew-resize" }}
      title={collapsed ? "拖动展开侧栏" : "拖动调整侧栏宽度，双击恢复默认"}
    />
  )
}
