import { useMediaQuery } from "./use-media-query"

/** 移动端断点：与 UnifiedShell 中已有的窄屏判断保持一致，避免出现第二套标准。 */
export const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)"

export function useIsMobile() {
  return useMediaQuery(MOBILE_BREAKPOINT_QUERY)
}
