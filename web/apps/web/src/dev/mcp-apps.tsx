import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider, ChatView } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.css"
import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"

function McpAppsDevelopmentPage() {
  const params = new URLSearchParams(location.search)
  const sessionId = params.get("session") ?? ""
  const client = useMemo(() => new BladeClient({ baseUrl: location.origin, token: () => null }), [])
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let disposed = false
    void client.auth.getMe().then((user) => {
      if (!disposed) client.setToken(user.token)
    }).catch(() => {}).finally(() => { if (!disposed) setReady(true) })
    return () => { disposed = true }
  }, [client])
  if (!sessionId) return <p>请选择已归档的会话。</p>
  if (!ready) return <p>正在加载</p>
  return <main style={{ height: "100dvh", maxWidth: 1000, margin: "0 auto", fontFamily: "system-ui" }}>
    <BladeProvider client={client}><ChatView sessionId={sessionId} /></BladeProvider>
  </main>
}

createRoot(document.getElementById("root")!).render(<McpAppsDevelopmentPage />)
