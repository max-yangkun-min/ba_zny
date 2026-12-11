import { deleteSessionEverywhere, useSessionStore, type SessionInfo } from "@/agent"
import type { SessionBatchSelect } from "../home/HomeSessionItem"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"

/**
 * 最近对话批量删除。
 * 每条走 deleteSessionEverywhere：DELETE /api/sessions/{id}，不带 delete_workspace。
 * 服务端默认不删工作区。凭证是页面客户端现有的登录票；嵌在父页面里时，
 * installEmbedParentToken 会把 blade-embed-token 补到同源 /api。不换超管票。
 */
export function useRecentBatchDelete(
  scopeIds: readonly string[],
  scopeKey: string,
  location: string,
  navigate: (to: string) => void,
  loadedSessions: readonly SessionInfo[],
) {
  const queryClient = useQueryClient()
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [failed, setFailed] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    setSelecting(false)
    setSelected(new Set())
    setError("")
    setFailed(new Set())
  }, [scopeKey])

  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Esc") return
      if (busy) return
      const target = event.target
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return
      setSelecting(false)
      setSelected(new Set())
      setError("")
      setFailed(new Set())
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [selecting, busy])

  function exitSelecting() {
    setSelecting(false)
    setSelected(new Set())
    setError("")
    setFailed(new Set())
  }

  function toggleMode() {
    if (busy) return
    if (selecting) exitSelecting()
    else setSelecting(true)
  }

  function selectAll() {
    if (busy) return
    setSelected(new Set(scopeIds))
  }

  function clearAll() {
    if (busy) return
    setSelected(new Set())
  }

  function propsFor(sessionId: string): SessionBatchSelect | undefined {
    if (!selecting || !scopeIds.includes(sessionId)) return undefined
    return {
      checked: selected.has(sessionId),
      failed: failed.has(sessionId),
      busy,
      onToggle: (checked) => {
        setSelected((current) => {
          const next = new Set(current)
          if (checked) next.add(sessionId)
          else next.delete(sessionId)
          return next
        })
      },
    }
  }

  async function confirm() {
    if (busy || selected.size === 0) return
    const ids = [...selected]
    setBusy(true)
    setError("")
    setFailed(new Set())
    const deleted: string[] = []
    const nextFailed = new Set<string>()
    await Promise.all(ids.map(async (id) => {
      try {
        await deleteSessionEverywhere(id, { deleteWorkspace: false })
        deleted.push(id)
      } catch {
        nextFailed.add(id)
      }
    }))
    setSelected((current) => {
      const next = new Set(current)
      for (const id of deleted) next.delete(id)
      return next
    })
    setFailed(nextFailed)
    setBusy(false)
    if (nextFailed.size > 0) setError("删除失败")
    else exitSelecting()
    const sessionStore = useSessionStore.getState()
    for (const id of deleted) {
      if (location === `/chat/${id}`) continue
      if (sessionStore.activeSessionId !== id) continue
      const nextId = loadedSessions.find((item) => item.id !== id && !deleted.includes(item.id))?.id
      if (nextId) sessionStore.setActiveSession(nextId)
      else sessionStore.clearActiveSession()
    }
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    if (deleted.some((id) => location === `/chat/${id}`)) navigate("/chat")
  }

  return {
    selecting,
    busy,
    error,
    selectedCount: selected.size,
    toggleMode,
    selectAll,
    clearAll,
    confirm,
    propsFor,
  }
}
