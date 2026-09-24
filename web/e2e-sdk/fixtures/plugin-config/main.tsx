import { BladeClient } from "@blade-hq/agent-client"
import { SessionPluginSelector } from "@blade-hq/agent-react/internal"
import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"

const params = new URLSearchParams(location.search)
const token = new URLSearchParams(location.hash.slice(1)).get("token") ?? ""
const sessionId = params.get("session") ?? ""
const client = new BladeClient({ baseUrl: location.origin, token })

function App() {
  const [side, setSide] = useState<"top" | "bottom">("bottom")
  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: 16, maxWidth: 380 }}>
      <h1 style={{ fontSize: 15, marginBottom: 8 }}>最小 SDK 页面 · 会话插件</h1>
      <p style={{ fontSize: 12, color: "#667085", marginBottom: 12 }}>
        session: {sessionId || "(未设置)"}
      </p>
      <SessionPluginSelector client={client} sessionId={sessionId} side={side} />
      <button type="button" style={{ marginLeft: 8 }} onClick={() => setSide(side === "top" ? "bottom" : "top")}>
        切换弹出方向
      </button>
      <div style={{ marginTop: 320, fontSize: 12, color: "#667085" }}>
        列表里的中文名与图标来自插件包声明；技术 ID 仍然是授权与调用的身份。
      </div>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
