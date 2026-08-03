export const ENTRY_SCROLL_MARGIN_PX = 24

export function calculateStickyAwareMargin(statusHeight = 0, statusBottomGap = 0) {
  return ENTRY_SCROLL_MARGIN_PX + Math.max(0, statusHeight) + Math.max(0, statusBottomGap)
}

export function normalizeScrollEntryKey(value: string | null | undefined): string | null {
  const text = value?.trim()
  return text ? text : null
}

export function calculateAnchoredScrollTop({
  scrollTop,
  containerTop,
  targetTop,
  margin = ENTRY_SCROLL_MARGIN_PX,
}: {
  scrollTop: number
  containerTop: number
  targetTop: number
  margin?: number
}) {
  return Math.max(0, scrollTop + targetTop - containerTop - margin)
}

export function calculateTrailingSpacerHeight({
  targetScrollTop,
  scrollHeight,
  clientHeight,
}: {
  targetScrollTop: number
  scrollHeight: number
  clientHeight: number
}) {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight)
  return Math.max(0, targetScrollTop - maxScrollTop)
}

export function resolveNewUserMessageKey({
  requestedKey,
  latestEntryId,
}: {
  requestedKey: number
  latestEntryId: string | undefined
}) {
  if (requestedKey > 0) return requestedKey
  return latestEntryId?.startsWith("local-user-") ? 1 : 0
}
