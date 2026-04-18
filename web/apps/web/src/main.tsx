import { useConfigStore } from "@/stores/config-store"
import { useEditorStore } from "@/stores/editor-store"
import * as Sentry from "@sentry/react"
import {
  attachHostBridgeListener,
  initSocket,
  setBaseUrl,
  setOnWorkspaceFilesChanged,
  setSocketBaseUrl,
  useAuthStore,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import "@agent/core/cards/register"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { App } from "./App"
import "./app.css"
import { AppCrashBoundary } from "./components/common/AppCrashBoundary"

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
attachHostBridgeListener(() => {
  const activeSessionId = useSessionStore.getState().activeSessionId
  return {
    sessionId: activeSessionId,
    activeSessionId,
    isStreaming: activeSessionId ? (useChatStore.getState().isStreaming[activeSessionId] ?? false) : false,
  }
})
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

async function initSentry(baseUrl: string) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/config`)
    if (res.ok) {
      const { sentryDsn } = (await res.json()) as { sentryDsn: string }
      if (sentryDsn) {
        Sentry.init({
          dsn: sentryDsn,
          integrations: [Sentry.browserTracingIntegration()],
          tracesSampleRate: 0.1,
        })
      }
    }
  } catch {
    // Sentry 初始化失败不影响主流程
  }
}

waitForConfig()
  .then(() => {
    void initSentry(currentBackendUrl)
    return useAuthStore.getState().checkAuth()
  })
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

function AppToaster() {
  const theme = useUiStore((state) => state.theme)

  return (
    <Toaster
      closeButton
      position="top-right"
      richColors
      theme={theme === "dark" ? "dark" : "light"}
    />
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AppCrashBoundary>
        <App />
      </AppCrashBoundary>
      <AppToaster />
    </QueryClientProvider>
  </StrictMode>,
)
