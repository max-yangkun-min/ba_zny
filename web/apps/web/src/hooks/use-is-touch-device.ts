import { useSyncExternalStore } from "react"

/**
 * 设备没有悬停能力（手机、平板等触屏设备）。
 *
 * 悬停才出现的行内操作每一行都要问一次，所以全站共用一个 MediaQueryList，不按行各挂监听。
 * 拿不到 matchMedia（测试环境）时按能悬停处理，保持桌面行为。
 */
const TOUCH_QUERY = "(hover: none)"

let touchQuery: MediaQueryList | null | undefined

function getTouchQuery() {
  if (touchQuery === undefined) {
    touchQuery = typeof window !== "undefined" && window.matchMedia ? window.matchMedia(TOUCH_QUERY) : null
  }
  return touchQuery
}

function subscribe(onChange: () => void) {
  const query = getTouchQuery()
  query?.addEventListener("change", onChange)
  return () => query?.removeEventListener("change", onChange)
}

function getSnapshot() {
  return getTouchQuery()?.matches ?? false
}

export function useIsTouchDevice() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
