import { useSessionStore } from "@bladeai/agent-kit"
import { useEffect } from "react"
import { AppShell } from "./layout/AppShell"

export function App() {
  const fetchSessions = useSessionStore((s) => s.fetchSessions)

  useEffect(() => {
    void fetchSessions()
  }, [fetchSessions])

  return <AppShell />
}
