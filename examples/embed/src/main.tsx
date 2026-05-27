import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import "@blade-hq/agent-kit/style.css"
import "leaflet/dist/leaflet.css"
import { App } from "./App"
import "./styles.css"

const baseUrl = (import.meta.env.VITE_BACKEND_URL as string | undefined)?.trim().replace(/\/$/, "") ?? ""
const TOKEN_KEY = "blade-sdk-embed-token"

const queryClient = new QueryClient()
const client = bootstrapBladeClient({
  baseUrl,
  token: () => localStorage.getItem(TOKEN_KEY)?.trim() || null,
})

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BladeClientProvider client={client}>
      <QueryClientProvider client={queryClient}>
        <App client={client} tokenStorageKey={TOKEN_KEY} />
        <Toaster position="top-center" />
      </QueryClientProvider>
    </BladeClientProvider>
  </StrictMode>,
)
