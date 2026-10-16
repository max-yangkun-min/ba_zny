import { useSyncExternalStore } from "react"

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
