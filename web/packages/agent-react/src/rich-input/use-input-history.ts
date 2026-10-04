import { useCallback, useEffect, useMemo, useState } from "react"
import type { BladeClient } from "@blade-hq/agent-client"
import { onInputCachesReset } from "../chat/runtime/input-cache-reset"
import { getInputHistoryGeneration } from "../chat/runtime/input-history-storage"
import { serializeEditorContent, type EditorJSON } from "./lib/composer-content"

import { copyEditorDocument } from "./lib/input-history-document"

const MAX_HISTORY_ENTRIES = 50
const HISTORY_VERSION = 2 as const

/** The editor document is authoritative; display text never grants mention identity. */
export interface InputHistoryEntry {
  version: 2
  document: EditorJSON
}

function getStorageKey(sessionId: string | null) {
  return sessionId ? `input-history:${sessionId}` : null
}

function copyEntry(value: unknown): InputHistoryEntry | null {
  if (!value || typeof value !== "object") return null
  const entry = value as InputHistoryEntry
  if (entry.version !== HISTORY_VERSION) return null
  const document = copyEditorDocument(entry.document)
  return document ? { version: HISTORY_VERSION, document } : null
}

function emptyEntry(): InputHistoryEntry {
  return { version: HISTORY_VERSION, document: { type: "doc", content: [{ type: "paragraph", content: [] }] } }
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

    // Session-local old formats deliberately expire rather than guessing identity from names.
    return parsed.flatMap((value) => {
      const entry = copyEntry(value)
      return entry ? [entry] : []
    }).slice(0, MAX_HISTORY_ENTRIES)
  } catch {
    return []
  }
}

export function useInputHistory(sessionId: string | null, client?: BladeClient) {
  const [generation, setGeneration] = useState(getInputHistoryGeneration)
  const storageKey = useMemo(() => getStorageKey(sessionId), [sessionId])
  const [entries, setEntries] = useState<InputHistoryEntry[]>([])
  const [cursor, setCursor] = useState<number | null>(null)
  const [draft, setDraft] = useState<InputHistoryEntry>(emptyEntry)

  useEffect(() => {
    setGeneration(getInputHistoryGeneration())
    setEntries(readEntries(storageKey))
    setCursor(null)
    setDraft(emptyEntry())
  }, [storageKey, client])

  useEffect(() => {
    if (!client) return
    return onInputCachesReset(client, () => {
      setGeneration(getInputHistoryGeneration())
      setEntries([])
      setCursor(null)
      setDraft(emptyEntry())
    })
  }, [client])

  const persistEntries = useCallback(
    (nextEntries: InputHistoryEntry[]) => {
      if (generation !== getInputHistoryGeneration() || typeof window === "undefined" || !storageKey) {
        return
      }

      try {
        window.sessionStorage.setItem(storageKey, JSON.stringify(nextEntries))
      } catch {
        // 忽略 sessionStorage 写入失败，避免打断输入流程
      }
    },
    [storageKey, generation],
  )

  const addEntry = useCallback(
    (value: unknown) => {
      if (generation !== getInputHistoryGeneration()) return
      const document = copyEditorDocument(value)
      if (!document || !serializeEditorContent(document).trim()) return

      setEntries((prev) => {
        if (generation !== getInputHistoryGeneration()) return prev
        const nextEntries = [{ version: HISTORY_VERSION, document }, ...prev].slice(0, MAX_HISTORY_ENTRIES)
        persistEntries(nextEntries)
        return nextEntries
      })
      setCursor(null)
      setDraft(emptyEntry())
    },
    [persistEntries, generation],
  )

  const navigateUp = useCallback(
    (currentDraft: EditorJSON = emptyEntry().document) => {
      if (generation !== getInputHistoryGeneration() || entries.length === 0) {
        return null
      }

      if (cursor == null) {
        setDraft(copyEntry({ version: HISTORY_VERSION, document: currentDraft }) ?? emptyEntry())
      }

      const nextCursor = cursor == null ? 0 : Math.min(cursor + 1, entries.length - 1)
      setCursor(nextCursor)
      return copyEntry(entries[nextCursor])
    },
    [cursor, entries, generation],
  )

  const navigateDown = useCallback((): InputHistoryEntry | null => {
    if (generation !== getInputHistoryGeneration() || cursor == null) {
      return null
    }

    if (cursor <= 0) {
      setCursor(null)
      return copyEntry(draft)!
    }

    const nextCursor = cursor - 1
    setCursor(nextCursor)
    return copyEntry(entries[nextCursor]) ?? copyEntry(draft)!
  }, [cursor, draft, entries, generation])

  const currentEntry: InputHistoryEntry =
    cursor == null ? copyEntry(draft)! : (copyEntry(entries[cursor]) ?? copyEntry(draft)!)

  return {
    addEntry,
    navigateUp,
    navigateDown,
    currentEntry,
    isNavigating: cursor != null,
  }
}
