import "@bladeai/agent-kit/cards/register"
import { AgentKitProvider } from "@bladeai/agent-kit/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode, useCallback } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { App } from "./App"
import "./app.css"

/** 空字符串时 SDK 使用当前页面 origin（配合 Vite proxy） */
const baseUrl = (import.meta.env.VITE_BACKEND_URL as string | undefined)?.trim().replace(/\/$/, "") ?? ""
const token = (import.meta.env.VITE_BLADE_AGENT_TOKEN as string | undefined)?.trim() || ""

const queryClient = new QueryClient()

function Root() {
  const getAccessToken = useCallback(() => token || null, [])
  const getSocketToken = useCallback(() => token || null, [])

  if (!token) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm">
        Set VITE_BLADE_AGENT_TOKEN in .env
      </div>
    )
  }

  return (
    <AgentKitProvider baseUrl={baseUrl} auth={{ getAccessToken, getSocketToken }}>
      <QueryClientProvider client={queryClient}>
        <App />
        <Toaster position="top-center" />
      </QueryClientProvider>
    </AgentKitProvider>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
