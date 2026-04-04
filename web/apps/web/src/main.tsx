import { useConfigStore } from "@/stores/config-store"
import { useEditorStore } from "@/stores/editor-store"
import {
  initSocket,
  setBaseUrl,
  setOnWorkspaceFilesChanged,
  setSocketBaseUrl,
  useAuthStore,
} from "@agent/core"
import "@agent/core/cards/register"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import "./app.css"

// Embed mode: accept backend_url from URL params
const params = new URLSearchParams(location.search)
const embeddedBackendUrl = params.get("backend_url")
const fallbackBackendUrl = import.meta.env.VITE_BACKEND_URL ?? ""

function resolveBackendUrl(configBackendUrl: string) {
  if (embeddedBackendUrl) {
    return embeddedBackendUrl
  }

  if (configBackendUrl) {
    return configBackendUrl
  }

  return fallbackBackendUrl
}

let currentBackendUrl = resolveBackendUrl(useConfigStore.getState().backendUrl)
setBaseUrl(currentBackendUrl)
setOnWorkspaceFilesChanged(({ filePath, sessionId }) => {
  void useEditorStore.getState().refreshFiles(sessionId, filePath ? [filePath] : undefined)
})

// Wait for WebDAV config to resolve before checking auth,
// so checkAuth hits the correct backend URL.
function waitForConfig(): Promise<void> {
  const state = useConfigStore.getState()
  if (state.initialized) return Promise.resolve()

  return new Promise<void>((resolve) => {
    const unsubscribe = useConfigStore.subscribe((next) => {
      if (next.initialized) {
        unsubscribe()
        const nextUrl = resolveBackendUrl(next.backendUrl)
        if (nextUrl !== currentBackendUrl) {
          currentBackendUrl = nextUrl
          setBaseUrl(nextUrl)
        }
        resolve()
      }
    })
  })
}

waitForConfig()
  .then(() => useAuthStore.getState().checkAuth())
  .finally(() => {
    initSocket(currentBackendUrl)
    useConfigStore.subscribe((state) => {
      const nextBackendUrl = resolveBackendUrl(state.backendUrl)
      if (nextBackendUrl === currentBackendUrl) {
        return
      }

      currentBackendUrl = nextBackendUrl
      setBaseUrl(nextBackendUrl)
      setSocketBaseUrl(nextBackendUrl)
    })
  })

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
})

;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
