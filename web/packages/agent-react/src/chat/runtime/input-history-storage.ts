let generation = 0

export function getInputHistoryGeneration(): number {
  return generation
}

export function resetInputHistoryStorage(): void {
  generation += 1
  if (typeof window === "undefined") return
  try {
    const keys = Object.keys(window.sessionStorage)
    for (const key of keys) {
      if (key.startsWith("input-history:")) window.sessionStorage.removeItem(key)
    }
  } catch {
  }
}
