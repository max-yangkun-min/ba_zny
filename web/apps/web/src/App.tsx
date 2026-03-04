import { useAuthStore } from "@agent/core"
import { AppShell } from "./components/layout/AppShell"
import { EmbedView } from "./pages/EmbedView"
import { LoginPage } from "./pages/LoginPage"

const params = new URLSearchParams(location.search)
const isEmbed = params.get("mode") === "embed"
const embedSessionId = params.get("session_id")

export function App() {
  const token = useAuthStore((s) => s.token)

  if (!token) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  return <AppShell />
}
