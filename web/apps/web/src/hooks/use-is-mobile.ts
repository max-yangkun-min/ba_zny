import { useMediaQuery } from "./use-media-query"

export const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)"

export function useIsMobile() {
  return useMediaQuery(MOBILE_BREAKPOINT_QUERY)
}
