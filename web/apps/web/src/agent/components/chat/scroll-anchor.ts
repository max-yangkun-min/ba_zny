export const ENTRY_SCROLL_MARGIN_PX = 24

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
