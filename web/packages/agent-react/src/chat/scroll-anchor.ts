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
  // 与 agent-react/MessageList.tsx 保持同名同签名；这里不能先把负的可滚动
  // 高度夹成 0，否则内容不足一屏时会漏算“填满视口”所需的空白。
  //
  // 两处 +1：use-stick-to-bottom 内部把"底部"定义成
  // `scrollHeight - 1 - clientHeight`（见它源码 state.targetScrollTop 的
  // getter），比我们这里"scrollHeight - clientHeight"少 1px。我们把
  // scrollTop 钉在自己算出来的 targetScrollTop 上之后，它内部有个不受
  // isAtBottom 影响、每次内容 resize 都会跑一次的防御性 clamp
  // （`if (scrollTop > targetScrollTop) scrollTop = targetScrollTop`），
  // 少这 1px 就会让这个 clamp 每次都判定"我们的位置比它认为的底部还低"，
  // 把 scrollTop 硬掰回去 1px，我们下一帧又纠正回来——高频的 ±1px 跳动，
  // 就是这次要修的那种"抖动"。多算这 1px 空白，让它自己算出来的"底部"
  // 跟我们的目标位置完全对齐，这个 clamp 就不会再触发。
  const anchorNeed = Math.max(0, targetScrollTop + clientHeight - scrollHeight + 1)
  const keepCurrentReachable = Math.max(0, currentScrollTop + clientHeight - scrollHeight + 1)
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

