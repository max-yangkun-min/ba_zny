import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "@blade-hq/agent-react"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "@blade-hq/agent-react/style.full.css"
import "./app.css"
import { App } from "./App"

// baseUrl 填 Blade Agent 后端地址（形如 http://<主机>:8020）；
// 留空表示同源，本地开发配合 Vite 代理使用。
const baseUrl = import.meta.env.VITE_BACKEND_URL?.trim().replace(/\/$/, "") ?? ""

// 一个应用只建一个 BladeClient：一条 Socket 连接、一份鉴权。
// 登录不用手工处理：未登录时 ChatView 会渲染登录按钮（弹窗授权）。
const client = new BladeClient({ baseUrl })

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BladeProvider client={client}>
      <App />
    </BladeProvider>
  </StrictMode>,
)
