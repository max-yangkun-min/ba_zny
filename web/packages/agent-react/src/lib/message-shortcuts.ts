function usesCommandKey(): boolean {
  if (typeof navigator === "undefined") return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
}

export function queueShortcutLabel(): string {
  return usesCommandKey() ? "⌘ Enter" : "Ctrl Enter"
}

export function isQueueShortcut(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return usesCommandKey() ? event.metaKey : event.ctrlKey
}
