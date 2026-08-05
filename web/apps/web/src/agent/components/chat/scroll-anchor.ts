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

export const NEW_TURN_SCROLL_DURATION_MS = 320
/** 距离小于这个像素数时看不出动画，直接落位。 */
export const NEW_TURN_SCROLL_MIN_DISTANCE_PX = 8
/** 距离超过这么多屏时直接跳过去：长距离滚动动画只会让人更晕。 */
export const NEW_TURN_SCROLL_MAX_SCREENS = 3
/** 滚动位置偏离动画写入值超过这么多像素，就认定是用户在自己滚。 */
export const MANUAL_SCROLL_TOLERANCE_PX = 2

export function shouldAnimateNewTurnScroll({
  fromScrollTop,
  targetScrollTop,
  clientHeight,
  prefersReducedMotion = false,
}: {
  fromScrollTop: number
  targetScrollTop: number
  clientHeight: number
  prefersReducedMotion?: boolean
}) {
  if (prefersReducedMotion) return false
  const distance = Math.abs(targetScrollTop - fromScrollTop)
  if (distance < NEW_TURN_SCROLL_MIN_DISTANCE_PX) return false
  return distance <= Math.max(clientHeight, 1) * NEW_TURN_SCROLL_MAX_SCREENS
}

export function calculateAnimatedScrollTop({
  fromScrollTop,
  targetScrollTop,
  elapsedMs,
  durationMs = NEW_TURN_SCROLL_DURATION_MS,
}: {
  fromScrollTop: number
  targetScrollTop: number
  elapsedMs: number
  durationMs?: number
}) {
  if (durationMs <= 0) return targetScrollTop
  const progress = Math.min(1, Math.max(0, elapsedMs / durationMs))
  const eased = 1 - (1 - progress) ** 3
  return fromScrollTop + (targetScrollTop - fromScrollTop) * eased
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
