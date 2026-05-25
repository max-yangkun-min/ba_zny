import {
  BladeClientProvider,
  bootstrapBladeClient,
} from "@blade-hq/agent-kit/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import "@blade-hq/agent-kit/style.css"
import { App } from "./App"
import "./app.css"

/** 空字符串时 SDK 使用当前页面 origin（配合 Vite proxy） */
const baseUrl = (import.meta.env.VITE_BACKEND_URL as string | undefined)?.trim().replace(/\/$/, "") ?? ""
const token = (import.meta.env.VITE_BLADE_AGENT_TOKEN as string | undefined)?.trim() || ""

const queryClient = new QueryClient()
const client = bootstrapBladeClient({ baseUrl, token: () => token || null })

function Root() {
  if (!token) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm">
        Set VITE_BLADE_AGENT_TOKEN in .env
      </div>
    )
  }

  return (
    <BladeClientProvider client={client}>
      <QueryClientProvider client={queryClient}>
        <App />
        <Toaster position="top-center" />
      </QueryClientProvider>
    </BladeClientProvider>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
