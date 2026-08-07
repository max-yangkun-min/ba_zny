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
  currentScrollTop = 0,
}: {
  targetScrollTop: number
  scrollHeight: number
  clientHeight: number
  /** 当前滚动位置：空白不能收到把它挤出可滚动范围，否则浏览器会把页面拽回去。 */
  currentScrollTop?: number
}) {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight)
  const anchorNeed = Math.max(0, targetScrollTop - maxScrollTop)
  const keepCurrentReachable = Math.max(0, currentScrollTop - maxScrollTop)
  return Math.max(anchorNeed, keepCurrentReachable)
}

/** 交还跟随时允许的位置误差：顶置落位有取整误差，太严格会漏掉正常情况。 */
export const PIN_HANDOVER_TOLERANCE_PX = 24

/**
 * 尾部空白收完时是否把“跟随到底”交还给滚动库。
 * 只有用户还停在顶置位置（或更靠下）才交还；他自己往上翻去看前文时不打扰。
 */
export function shouldHandOverToFollow({
  currentScrollTop,
  targetScrollTop,
  tolerance = PIN_HANDOVER_TOLERANCE_PX,
}: {
  currentScrollTop: number
  targetScrollTop: number
  tolerance?: number
}) {
  return currentScrollTop >= targetScrollTop - tolerance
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

/** 导航跳转（点击右侧发言导航）用的平滑滚动时长。
 *  距离越远给的时间越长，让向上跳回前文也保持顺滑，但又封顶避免长距离久拖。 */
export const NAV_TURN_SCROLL_MIN_DISTANCE_PX = 8
export const NAV_TURN_SCROLL_BASE_DURATION_MS = 320
export const NAV_TURN_SCROLL_PER_SCREEN_MS = 120
export const NAV_TURN_SCROLL_MAX_DURATION_MS = 880

export function calculateNavScrollDuration(distance = 0, screenPx = 900): number {
  if (distance < NAV_TURN_SCROLL_MIN_DISTANCE_PX) return 0
  const extra = Math.round(distance / screenPx) * NAV_TURN_SCROLL_PER_SCREEN_MS
  return Math.min(NAV_TURN_SCROLL_MAX_DURATION_MS, NAV_TURN_SCROLL_BASE_DURATION_MS + extra)
}

/** 导航收敛阶段逐段向上爬的步长与间隔：越过估算低估，强制目标行挂载到虚拟窗口。 */
export const SETTLE_CREEP_PX = 140
export const SETTLE_STEP_MS = 24
