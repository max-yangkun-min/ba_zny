import { useSession } from "@blade-hq/agent-kit/react"
import { useEffect } from "react"
import { AppShell } from "./layout/AppShell"

export function App() {
  const { fetchSessions } = useSession()

  useEffect(() => {
    void fetchSessions()
  }, [fetchSessions])

  return <AppShell />
}
