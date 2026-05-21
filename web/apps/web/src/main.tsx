import { useConfigStore } from "@/stores/config-store"
import { useEditorStore } from "@/stores/editor-store"
import * as Sentry from "@sentry/react"
import {
  attachHostBridgeListener,
  initSocket,
  resolveEffectiveTheme,
  setBaseUrl,
  setOnWorkspaceFilesChanged,
  setSocketBaseUrl,
  setAnalyticsClient,
  useChatStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit"
import "@blade-hq/agent-kit/cards/register"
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
const isSharePage = location.pathname.startsWith("/share/")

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
  if (!filePath || filePath === "skill_data/SKILL.md") {
    void queryClient.invalidateQueries({ queryKey: ["skill-content", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["skill-info", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
  }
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

async function loadRuntimeConfig(baseUrl: string) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/config`)
    if (!res.ok) return
    const {
      sentryDsn,
      posthogKey,
      posthogHost,
      asrEnabled,
      asrProvider,
      publicSharingEnabled,
      memoryEnabled,
    } = (await res.json()) as {
      sentryDsn?: string
      posthogKey?: string
      posthogHost?: string
      asrEnabled?: boolean
      asrProvider?: "volcengine" | "qwen"
      publicSharingEnabled?: boolean
      memoryEnabled?: boolean
    }
    if (sentryDsn) {
      Sentry.init({
        dsn: sentryDsn,
        integrations: [Sentry.browserTracingIntegration()],
        tracesSampleRate: 0.1,
      })
    }
    useRuntimeFeaturesStore.getState().setFeatures({
      asrEnabled: !!asrEnabled,
      asrProvider: asrProvider ?? "volcengine",
      publicSharingEnabled: !!publicSharingEnabled,
      memoryEnabled: !!memoryEnabled,
    })
    if (posthogKey) {
      const apiHost = posthogHost || "https://us.i.posthog.com"
      const isPostHogCloud = /\.i\.posthog\.com$/i.test(new URL(apiHost).hostname)
      const assetHost = isPostHogCloud
        ? apiHost.replace(/^(https?:\/\/)([^.]+)/, "$1$2-assets")
        : apiHost
      await new Promise<void>((resolve) => {
        const script = document.createElement("script")
        script.src = `${assetHost}/static/array.js`
        script.async = true
        script.onload = () => {
          const ph = (window as unknown as { posthog?: { init: (k: string, c: object) => void } }).posthog
          if (!ph) {
            resolve()
            return
          }
          ph.init(posthogKey, {
            api_host: apiHost,
            person_profiles: "always",
            disable_session_recording: true,
            capture_pageview: true,
          })
          setAnalyticsClient(ph as never)
          resolve()
        }
        script.onerror = () => resolve()
        document.head.appendChild(script)
      })
    }
  } catch {
    // 配置加载失败不影响主流程
  }
}

waitForConfig()
  .then(() => {
    void loadRuntimeConfig(currentBackendUrl)
  })
  .finally(() => {
    if (!isSharePage) {
      initSocket(currentBackendUrl)
    }
    useConfigStore.subscribe((state) => {
      const nextBackendUrl = resolveBackendUrl(state.backendUrl)
      if (nextBackendUrl === currentBackendUrl) {
        return
      }

      currentBackendUrl = nextBackendUrl
      setBaseUrl(nextBackendUrl)
      if (!isSharePage) {
        setSocketBaseUrl(nextBackendUrl)
      }
    })
  })

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
})

;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

const OVERSIZED_FILE_TOASTER_ID = "oversized-file-toast"

function AppToaster() {
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  return (
    <>
      <Toaster
        closeButton
        position="top-right"
        richColors
        theme={effectiveTheme}
      />
      <Toaster
        id={OVERSIZED_FILE_TOASTER_ID}
        className="screen-center-toaster"
        closeButton
        position="top-center"
        richColors
        theme={effectiveTheme}
        visibleToasts={1}
      />
    </>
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

if (import.meta.env.DEV) {
  void import("@blade-hq/agent-kit/devtools/bridge-devtools").then((m) => {
    m.mountBridgeDevtools()
  })
}
