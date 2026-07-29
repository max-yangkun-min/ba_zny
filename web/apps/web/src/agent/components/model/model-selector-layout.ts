export type ModelDropdownPlacement = "top" | "bottom"

type TriggerBounds = {
  top: number
  bottom: number
}

type ModelDropdownLayout = {
  placement: ModelDropdownPlacement
  listMaxHeight: number
}

const DROPDOWN_GAP = 8
const VIEWPORT_PADDING = 8
const FILTER_SECTION_HEIGHT = 49
const MIN_LIST_HEIGHT = 72
const MAX_LIST_HEIGHT = 220

export function resolveModelDropdownLayout(
  trigger: TriggerBounds,
  viewportHeight: number,
  preferredPlacement: ModelDropdownPlacement,
): ModelDropdownLayout {
  const availableByPlacement: Record<ModelDropdownPlacement, number> = {
    top: trigger.top - DROPDOWN_GAP - VIEWPORT_PADDING,
    bottom: viewportHeight - trigger.bottom - DROPDOWN_GAP - VIEWPORT_PADDING,
  }
  const alternatePlacement = preferredPlacement === "top" ? "bottom" : "top"
  const minimumDropdownHeight = FILTER_SECTION_HEIGHT + MIN_LIST_HEIGHT
  const preferredSpace = availableByPlacement[preferredPlacement]
  const alternateSpace = availableByPlacement[alternatePlacement]
  const placement =
    preferredSpace < minimumDropdownHeight && alternateSpace > preferredSpace
      ? alternatePlacement
      : preferredPlacement
  const listMaxHeight = Math.max(
    0,
    Math.min(MAX_LIST_HEIGHT, Math.floor(availableByPlacement[placement] - FILTER_SECTION_HEIGHT)),
  )

  return { placement, listMaxHeight }
}
