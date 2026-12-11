/** 下方至少能放下一块可滚动菜单时，不因为上方更空而翻上去。 */
export const COMPOSER_POPOVER_MIN_PX = 160

const VIEWPORT_EDGE_PX = 12

/**
 * 打开时用触发按钮相对视口的位置判一次方向。
 * 下方剩余高度（扣掉 sideOffset）达到阈值就留在下方，maxHeight 用这段剩余高度；
 * 只有低于阈值才改为向上，并用上方剩余高度。
 */
export function composerPopoverSide(
  rect: Pick<DOMRect, "top" | "bottom">,
  sideOffset = 8,
): { side: "top" | "bottom"; maxHeight: number } {
  const below = window.innerHeight - rect.bottom - sideOffset
  const above = rect.top - sideOffset
  if (below >= COMPOSER_POPOVER_MIN_PX) {
    return { side: "bottom", maxHeight: Math.floor(Math.max(0, below - VIEWPORT_EDGE_PX)) }
  }
  return { side: "top", maxHeight: Math.floor(Math.max(0, above - VIEWPORT_EDGE_PX)) }
}
