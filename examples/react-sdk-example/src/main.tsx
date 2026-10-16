import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "@blade-hq/agent-react"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "@blade-hq/agent-react/style.full.css"
import "./app.css"
import { App } from "./App"

const baseUrl = import.meta.env.VITE_BACKEND_URL?.trim().replace(/\/$/, "") ?? ""

const client = new BladeClient({ baseUrl })

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BladeProvider client={client}>
      <App />
    </BladeProvider>
  </StrictMode>,
)
