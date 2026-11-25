import { useSessionStore, useUiStore } from "@/agent"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { useEffect, useRef } from "react"
import { toast } from "sonner"
import { useLocation, useSearch } from "wouter"
import { useLiveLocation } from "../layout/RouteTransition"

export function useOpenSessionFileQuery(sessionId: string | null | undefined) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [location] = useLocation()
  const search = useSearch()
  const { path: livePath, search: liveSearch } = useLiveLocation()
  const handledRef = useRef<string | null>(null)

  useEffect(() => {
    if (!sessionId || activeSessionId !== sessionId || typeof window === "undefined") return

    if (location !== livePath || search !== liveSearch) return
    const params = new URLSearchParams(window.location.search)
    const path = params.get("file")?.trim()
    if (!path) {
      handledRef.current = null
      return
    }

    const name = params.get("name")?.trim() || path.split("/").pop() || path
    const key = `${sessionId}:${path}:${name}`
    if (handledRef.current === key) return
    handledRef.current = key

    params.delete("file")
    params.delete("name")
    const nextQuery = params.toString()
    const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`
    window.history.replaceState(window.history.state, "", nextUrl)

    void openSessionFileInPreview(sessionId, path, name, pushArtifact).then((opened) => {
      if (!opened) {
        toast.error("文件已移动或暂时无法打开")
      }
    })
  }, [activeSessionId, livePath, liveSearch, location, pushArtifact, search, sessionId])
}
