import { normalizeTopicAssetRefs, type TopicAssetRef } from "@blade-hq/agent-client"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { KbMentionRef } from "./lib/composer-content"

const MAX_HISTORY_ENTRIES = 50

/** 一条历史记录：文字 + 这条消息里 @ 过的知识库（召回时用来复原真的 kbMention
 * 节点，不然画面上还是 "@库名" 但已经是纯文本，kb_search 拿不到 kbIds）。 */
export interface InputHistoryEntry {
  text: string
  kbMentions: KbMentionRef[]
  topicAssetRefs?: TopicAssetRef[]
}

function getStorageKey(sessionId: string | null) {
  return sessionId ? `input-history:${sessionId}` : null
}

function isKbMentionRef(value: unknown): value is KbMentionRef {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kbId?: unknown }).kbId === "number" &&
    typeof (value as { name?: unknown }).name === "string"
  )
}

function isHistoryEntry(value: unknown): value is InputHistoryEntry {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as { text?: unknown; kbMentions?: unknown }
  if (typeof candidate.text !== "string") return false
  return candidate.kbMentions === undefined || (Array.isArray(candidate.kbMentions) && candidate.kbMentions.every(isKbMentionRef))
}

function readEntries(storageKey: string | null): InputHistoryEntry[] {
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

    // 旧格式（纯字符串数组）没有 kbMentions，这里直接过滤掉而不是硬凑一个空数组
    // 兼容——sessionStorage 只活在这一个标签页，丢掉几条历史比继续装作能用更安全。
    return parsed
      .filter(isHistoryEntry)
      .map((entry) => ({ text: entry.text, kbMentions: entry.kbMentions ?? [], topicAssetRefs: normalizeTopicAssetRefs(entry.topicAssetRefs) }))
      .slice(0, MAX_HISTORY_ENTRIES)
  } catch {
    return []
  }
}

export function useInputHistory(sessionId: string | null) {
  const storageKey = useMemo(() => getStorageKey(sessionId), [sessionId])
  const [entries, setEntries] = useState<InputHistoryEntry[]>([])
  const [cursor, setCursor] = useState<number | null>(null)
  const [draft, setDraft] = useState("")

  useEffect(() => {
    setEntries(readEntries(storageKey))
    setCursor(null)
    setDraft("")
  }, [storageKey])

  const persistEntries = useCallback(
    (nextEntries: InputHistoryEntry[]) => {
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
    (value: string, kbMentions: KbMentionRef[] = [], topicAssetRefs: TopicAssetRef[] = []) => {
      if (!value.trim()) {
        return
      }

      setEntries((prev) => {
        const nextEntries = [{ text: value, kbMentions, topicAssetRefs }, ...prev].slice(0, MAX_HISTORY_ENTRIES)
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

  const navigateDown = useCallback((): InputHistoryEntry | null => {
    if (cursor == null) {
      return null
    }

    if (cursor <= 0) {
      setCursor(null)
      return { text: draft, kbMentions: [] }
    }

    const nextCursor = cursor - 1
    setCursor(nextCursor)
    return entries[nextCursor] ?? { text: draft, kbMentions: [] }
  }, [cursor, draft, entries])

  const currentEntry: InputHistoryEntry =
    cursor == null ? { text: draft, kbMentions: [] } : (entries[cursor] ?? { text: draft, kbMentions: [] })

  return {
    addEntry,
    navigateUp,
    navigateDown,
    currentEntry,
    isNavigating: cursor != null,
  }
}
