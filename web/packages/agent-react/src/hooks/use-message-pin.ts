import { useCallback, useEffect, useRef } from "react"

const DEFAULT_MARGIN_PX = 24
const MANUAL_SCROLL_TOLERANCE_PX = 2

export interface UseMessagePinOptions {
  targetKey: string | null
  pinTarget: boolean
  /**
   * 省略时按旧行为处理（视为一直流式中，只靠 targetKey 变化释放）——
   * useMessagePin 是导出的公开 hook，加这个字段前如果直接改成必填，
   * 所有已经在调用这个 hook 的外部使用方都会编译不过。
   */
  isStreaming?: boolean
  layoutKey?: string
  getScrollElement: () => HTMLElement | null
  getContentElement?: () => HTMLElement | null
  getTargetElement: () => HTMLElement | null
  getTargetScrollTop?: (scroll: HTMLElement) => number | null
  getSpacerHeight: () => number
  setSpacerHeight: (height: number) => void
  stopAutoScroll: () => void
  scrollToBottom: () => void
  margin?: number
}

/**
 * 用户发言顶置的共享状态机。SDK 和内置轻量列表只提供 DOM/虚拟列表适配器，
 * 触发、调度、resize、手动接管和跟随交还的决策只在这里维护。
 */
export function useMessagePin({
  targetKey,
  pinTarget,
  isStreaming = true,
  layoutKey,
  getScrollElement,
  getContentElement,
  getTargetElement,
  getTargetScrollTop,
  getSpacerHeight,
  setSpacerHeight,
  stopAutoScroll,
  // 不再内部调用（见下面 reposition 里的说明），但这是公开的 SDK hook 参数，
  // 删掉会让已经传这个 prop 的调用方在 TS 严格类型下编译不过——留着接口
  // 不动，只是这里不再用它。
  // biome-ignore lint/correctness/noUnusedVariables: 保留公开 API 形状
  scrollToBottom,
  margin = DEFAULT_MARGIN_PX,
}: UseMessagePinOptions) {
  const pinActiveRef = useRef(false)
  const frameRef = useRef<number | null>(null)
  const retryTimeoutRef = useRef<number | null>(null)
  const manualScrollCheckTimeoutRef = useRef<number | null>(null)
  const repositionPendingRef = useRef(false)
  const pinnedTargetScrollTopRef = useRef<number | null>(null)
  const appliedTargetKeyRef = useRef<string | null>(null)
  const initialObservedTargetKeyRef = useRef<string | null>(pinTarget ? null : targetKey)
  const observedTargetKeyRef = useRef<string | null>(initialObservedTargetKeyRef.current)
  const setSpacerHeightRef = useRef(setSpacerHeight)
  setSpacerHeightRef.current = setSpacerHeight

  const release = useCallback(() => {
    if (!pinActiveRef.current) return
    pinActiveRef.current = false
    repositionPendingRef.current = false
    pinnedTargetScrollTopRef.current = null
    if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
    frameRef.current = null
    if (manualScrollCheckTimeoutRef.current != null) {
      clearTimeout(manualScrollCheckTimeoutRef.current)
      manualScrollCheckTimeoutRef.current = null
    }
    setSpacerHeightRef.current(0)
  }, [])

  const reposition = useCallback(
    () => {
      const scroll = getScrollElement()
      const target = getTargetElement()
      if (!scroll || !pinActiveRef.current) return

      const targetScrollTop = target
        ? Math.max(
            0,
            scroll.scrollTop +
              target.getBoundingClientRect().top -
              scroll.getBoundingClientRect().top -
              margin,
          )
        : getTargetScrollTop?.(scroll)
      if (targetScrollTop == null) return
      const previousSpacerHeight = getSpacerHeight()
      const baseScrollHeight = scroll.scrollHeight - previousSpacerHeight
      // +1：use-stick-to-bottom 内部把"底部"定义成
      // `scrollHeight - 1 - clientHeight`（见它源码 state.targetScrollTop 的
      // getter），比这里"scrollHeight - clientHeight"少 1px。scrollTop 钉在
      // targetScrollTop 上之后，它内部一个不受 isAtBottom 影响、每次内容
      // resize 都会跑一次的防御性 clamp（`if (scrollTop > targetScrollTop)
      // scrollTop = targetScrollTop`），少这 1px 就会让这个 clamp 判定"当前
      // 位置比它认为的底部还低"，把 scrollTop 硬掰回去 1px，下一帧又纠正
      // 回来——高频的 ±1px 抖动。多算这 1px 空白，让它自己算出来的"底部"
      // 跟这里的目标位置完全对齐，这个 clamp 就不会再触发。
      const nextSpacerHeight = Math.max(
        0,
        targetScrollTop + scroll.clientHeight - baseScrollHeight + 1,
      )
      setSpacerHeightRef.current(nextSpacerHeight)
      pinnedTargetScrollTopRef.current = targetScrollTop

      stopAutoScroll()
      scroll.scrollTop = targetScrollTop
      // A zero spacer on the first placement is valid: the target may already
      // fill the viewport, and releasing here would immediately scroll its
      // beginning away. Hand over only after an existing positive spacer has
      // been consumed by response growth.
      //
      // Handing over used to call scrollToBottom() here, but that forced jump
      // is exactly the "pins to top then snaps back down" glitch: it fires
      // mid-stream, whenever growth happens to consume the spacer in one
      // frame, not only once the response is actually done. Release control
      // in place instead and let the caller's own scroll-follow behavior (or
      // the user) decide whether to continue tracking new content.
      if (nextSpacerHeight === 0 && previousSpacerHeight > 0) {
        pinActiveRef.current = false
      }
    },
    [
      getScrollElement,
      getSpacerHeight,
      getTargetElement,
      getTargetScrollTop,
      margin,
      stopAutoScroll,
    ],
  )

  const scheduleReposition = useCallback(
    () => {
      if (!pinActiveRef.current) return
      repositionPendingRef.current = true
      if (frameRef.current != null) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        const shouldReposition = repositionPendingRef.current
        repositionPendingRef.current = false
        if (shouldReposition) reposition()
      })
    },
    [reposition],
  )

  useEffect(() => {
    if (!targetKey) {
      release()
      appliedTargetKeyRef.current = null
      observedTargetKeyRef.current = null
      return
    }
    if (!pinTarget) {
      // 目标被确认成同一个 key（没有回滚）时，仅凭 key 不变没法判断"该不该
      // 继续顶置"——还要看回复是不是还在流式生成：一旦不在流式中，哪怕 key
      // 没变也要释放，否则一个在 spacer 消耗完之前就说完的短回复会一直卡着
      // 顶置，直到下一轮或用户手动滚动才放手，和刷新页面重新加载同一段历史
      // 时的效果不一致。注意这条只在调用方已经把 pinTarget 判定为 false 时
      // 才生效——对"目标永远拿不到确认信号"的调用方（比如没有 entry_id 的
      // 纯 LLM 消息），isStreaming 该由调用方自己并入 pinTarget 的判定里，
      // 不能在这个分支之外再单独兜底，否则会连"还没开始生成、pinTarget 仍
      // 应保持"的正常间隙也一并释放掉。
      if (
        pinActiveRef.current &&
        appliedTargetKeyRef.current != null &&
        (appliedTargetKeyRef.current !== targetKey || !isStreaming)
      ) {
        release()
      }
      observedTargetKeyRef.current = targetKey
      return
    }
    if (appliedTargetKeyRef.current === targetKey) {
      observedTargetKeyRef.current = targetKey
      return
    }
    if (observedTargetKeyRef.current === targetKey) return

    appliedTargetKeyRef.current = targetKey
    observedTargetKeyRef.current = targetKey
    pinActiveRef.current = true
    stopAutoScroll()
    scheduleReposition()
    if (retryTimeoutRef.current != null) clearTimeout(retryTimeoutRef.current)
    retryTimeoutRef.current = window.setTimeout(() => {
      retryTimeoutRef.current = null
      scheduleReposition()
    }, 80)
  }, [isStreaming, pinTarget, release, scheduleReposition, stopAutoScroll, targetKey])

  useEffect(() => {
    if (layoutKey !== undefined) scheduleReposition()
  }, [layoutKey, scheduleReposition])

  useEffect(() => {
    const scroll = getScrollElement()
    if (!scroll) return
    const content = getContentElement?.()
    const observer = new ResizeObserver(scheduleReposition)
    observer.observe(scroll)
    if (content && content !== scroll) observer.observe(content)
    window.addEventListener("resize", scheduleReposition)
    window.visualViewport?.addEventListener("resize", scheduleReposition)

    const handleScroll = () => {
      if (!pinActiveRef.current) return
      if (manualScrollCheckTimeoutRef.current != null) {
        clearTimeout(manualScrollCheckTimeoutRef.current)
      }
      manualScrollCheckTimeoutRef.current = window.setTimeout(() => {
        manualScrollCheckTimeoutRef.current = null
        if (!pinActiveRef.current || repositionPendingRef.current) return
        const targetScrollTop = pinnedTargetScrollTopRef.current
        if (
          targetScrollTop != null &&
          Math.abs(scroll.scrollTop - targetScrollTop) > MANUAL_SCROLL_TOLERANCE_PX
        ) {
          release()
        }
      }, 0)
    }
    scroll.addEventListener("scroll", handleScroll, { passive: true })
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", scheduleReposition)
      window.visualViewport?.removeEventListener("resize", scheduleReposition)
      scroll.removeEventListener("scroll", handleScroll)
    }
  }, [getContentElement, getScrollElement, release, scheduleReposition])

  useEffect(
    () => () => {
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
      if (retryTimeoutRef.current != null) clearTimeout(retryTimeoutRef.current)
      retryTimeoutRef.current = null
      if (manualScrollCheckTimeoutRef.current != null) {
        clearTimeout(manualScrollCheckTimeoutRef.current)
      }
      manualScrollCheckTimeoutRef.current = null
      repositionPendingRef.current = false
      pinnedTargetScrollTopRef.current = null
      appliedTargetKeyRef.current = null
      observedTargetKeyRef.current = initialObservedTargetKeyRef.current
      pinActiveRef.current = false
      setSpacerHeightRef.current(0)
    },
    [],
  )

  const isActive = useCallback(() => pinActiveRef.current, [])
  return { release, isActive }
}
