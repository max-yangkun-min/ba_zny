import { useCallback, useEffect, useMemo, useState } from "react"

const MAX_HISTORY_ENTRIES = 50

function getStorageKey(sessionId: string | null) {
  return sessionId ? `input-history:${sessionId}` : null
}

function readEntries(storageKey: string | null) {
  if (typeof window === "undefined" || !storageKey) {
    return []
  }

  try {
    const raw = window.sessionStorage.getItem(storageKey)
    if (!raw) {
      return []
    }

    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }

    return parsed.filter((item): item is string => typeof item === "string").slice(0, MAX_HISTORY_ENTRIES)
  } catch {
    return []
  }
}

export function useInputHistory(sessionId: string | null) {
  const storageKey = useMemo(() => getStorageKey(sessionId), [sessionId])
  const [entries, setEntries] = useState<string[]>([])
  const [cursor, setCursor] = useState<number | null>(null)
  const [draft, setDraft] = useState("")

  useEffect(() => {
    setEntries(readEntries(storageKey))
    setCursor(null)
    setDraft("")
  }, [storageKey])

  const persistEntries = useCallback(
    (nextEntries: string[]) => {
      if (typeof window === "undefined" || !storageKey) {
        return
      }

      try {
        window.sessionStorage.setItem(storageKey, JSON.stringify(nextEntries))
      } catch {
        // 忽略 sessionStorage 写入失败，避免打断输入流程
      }
    },
    [storageKey],
  )

  const addEntry = useCallback(
    (value: string) => {
      if (!value.trim()) {
        return
      }

      setEntries((prev) => {
        const nextEntries = [value, ...prev].slice(0, MAX_HISTORY_ENTRIES)
        persistEntries(nextEntries)
        return nextEntries
      })
      setCursor(null)
      setDraft("")
    },
    [persistEntries],
  )

  const navigateUp = useCallback(
    (currentDraft = "") => {
      if (entries.length === 0) {
        return null
      }

      if (cursor == null) {
        setDraft(currentDraft)
      }

      const nextCursor = cursor == null ? 0 : Math.min(cursor + 1, entries.length - 1)
      setCursor(nextCursor)
      return entries[nextCursor] ?? null
    },
    [cursor, entries],
  )

  const navigateDown = useCallback(() => {
    if (cursor == null) {
      return null
    }

    if (cursor <= 0) {
      setCursor(null)
      return draft
    }

    const nextCursor = cursor - 1
    setCursor(nextCursor)
    return entries[nextCursor] ?? draft
  }, [cursor, draft, entries])

  const currentEntry = cursor == null ? draft : (entries[cursor] ?? draft)

  return {
    addEntry,
    navigateUp,
    navigateDown,
    currentEntry,
    isNavigating: cursor != null,
  }
}
