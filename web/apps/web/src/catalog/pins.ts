import { useCallback, useMemo, useState } from "react"
import { useAuthStore } from "@/agent/stores/auth-store"

export const PIN_STORAGE_KEY = "blade-ui-pins-v1"
export type PinKind = "skill" | "kb" | "agent"

interface PinUser {
  skill: string[]
  kb: string[]
  agent: string[]
}

function cleanPinId(id: unknown): string {
  const text = String(id ?? "")
  if (!text || text.length > 200 || /[\u0000-\u001f]/.test(text)) return ""
  return text
}

function emptyUser(): PinUser {
  return { skill: [], kb: [], agent: [] }
}

function readStore(): Record<string, PinUser> {
  try {
    const text = localStorage.getItem(PIN_STORAGE_KEY) || ""
    if (!text) return {}
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return parsed as Record<string, PinUser>
  } catch {
    return {}
  }
}

function listFor(userKey: string, kind: PinKind): string[] {
  if (!userKey) return []
  const list = readStore()[userKey]?.[kind]
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const entry of list) {
    const id = cleanPinId(entry)
    if (id) out.push(id)
    if (out.length >= 100) break
  }
  return out
}

export function orderByPins<T>(items: T[], pins: string[], idOf: (item: T) => string): T[] {
  if (!pins.length || !items.length) return items
  const rank = new Map(pins.map((id, index) => [id, index]))
  const tagged = items.map((item, index) => ({ item, index, rank: rank.get(idOf(item)) ?? -1 }))
  if (!tagged.some((entry) => entry.rank !== -1)) return items
  tagged.sort((a, b) => {
    if (a.rank !== -1 && b.rank !== -1) return a.rank - b.rank
    if (a.rank !== -1) return -1
    if (b.rank !== -1) return 1
    return a.index - b.index
  })
  return tagged.map((entry) => entry.item)
}

export function usePins(kind: PinKind) {
  const user = useAuthStore((state) => state.user)
  const userKey = cleanPinId(user?.id || user?.username || "")
  const [revision, setRevision] = useState(0)
  const pins = useMemo(() => listFor(userKey, kind), [userKey, kind, revision])
  const toggle = useCallback((id: string) => {
    const clean = cleanPinId(id)
    if (!userKey || !clean) return
    const store = readStore()
    const prev = store[userKey]
    const userPins = {
      skill: Array.isArray(prev?.skill) ? [...prev.skill] : [],
      kb: Array.isArray(prev?.kb) ? [...prev.kb] : [],
      agent: Array.isArray(prev?.agent) ? [...prev.agent] : [],
    }
    const next: string[] = []
    let found = false
    for (const held of userPins[kind]) {
      const value = cleanPinId(held)
      if (!value) continue
      if (value === clean) {
        found = true
        continue
      }
      next.push(value)
    }
    if (!found) next.unshift(clean)
    userPins[kind] = next.slice(0, 100)
    store[userKey] = userPins
    try {
      localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify(store))
    } catch {
      return
    }
    setRevision((value) => value + 1)
  }, [kind, userKey])
  const isPinned = useCallback((id: string) => pins.includes(cleanPinId(id)), [pins])
  const order = useCallback(<T,>(items: T[], idOf: (item: T) => string) => orderByPins(items, pins, idOf), [pins])
  return { pins, toggle, isPinned, order, userKey }
}
