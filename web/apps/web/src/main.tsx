import { useConfigStore } from "@/stores/config-store"
import { useEditorStore } from "@/stores/editor-store"
import * as Sentry from "@sentry/react"
import {
  BladeClientProvider,
  attachClientToStores,
  bootstrapBladeClient,
  getSocket,
  isAnalyticsGenerationCurrent,
  resolveEffectiveTheme,
  setAnalyticsDisabled,
  setAnalyticsClient,
  setAnalyticsLoading,
  useRuntimeFeaturesStore,
  useUiStore,
} from "@/agent"
import {
  AuthQueryClientProvider,
  getActiveQueryClient,
} from "@/agent/lib/auth-query-cache"
import "@/agent/cards/register"
import { QueryClient } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { App } from "./App"
import "./app.css"
import { AppCrashBoundary } from "./components/common/AppCrashBoundary"
import { appDevBoardProjectQueryKey } from "./components/layout/app-dev-board-project"
import { registerStaleChunkReload } from "./lib/stale-chunk-reload"
import { APP_VERSION } from "./lib/app-version"
import { checkForAppUpdate, setupNativeShell } from "./lib/native-shell"
import { initializePlatformEndpoints } from "./lib/platform-endpoints"
import { useRenderModeStore } from "./stores/render-mode-store"

// 发版后旧标签页导航到新 chunk 会 404，静默刷新一次拿到新版本
registerStaleChunkReload()

// 原生壳内：长时间后台后回前台重载，避免一直挂在旧版前端。浏览器里是空操作
setupNativeShell()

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
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
})

;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

const client = bootstrapBladeClient({
  baseUrl: currentBackendUrl,
  streamTokens: useRenderModeStore.getState().renderMode !== "lite",
})

useRenderModeStore.subscribe((state, previous) => {
  if (state.renderMode === previous.renderMode) return
  getSocket().setStreamTokens(state.renderMode !== "lite")
})

function applyBackendUrl(nextUrl: string) {
  if (nextUrl === currentBackendUrl) {
    return
  }
  currentBackendUrl = nextUrl
  client.setBaseUrl(nextUrl)
  attachClientToStores(client)
}

window.addEventListener("blade:workspace-files-changed", (event) => {
  const { filePath, sessionId, workspacePath } = (
    event as CustomEvent<{
      filePath?: string
      sessionId: string
      workspacePath?: string
    }>
  ).detail
  void useEditorStore.getState().refreshFiles(sessionId, filePath ? [filePath] : undefined)
  if (workspacePath) {
    void getActiveQueryClient().invalidateQueries({
      queryKey: appDevBoardProjectQueryKey(sessionId),
    })
  }
  if (!filePath || filePath === "skill_data/SKILL.md") {
    const activeQueryClient = getActiveQueryClient()
    void activeQueryClient.invalidateQueries({ queryKey: ["skill-content", sessionId] })
    void activeQueryClient.invalidateQueries({ queryKey: ["skill-info", sessionId] })
    void activeQueryClient.invalidateQueries({
      queryKey: ["sessions", sessionId, "skill-info"],
    })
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
        applyBackendUrl(nextUrl)
        resolve()
      }
    })
  })
}

async function loadRuntimeConfig(
  baseUrl: string,
  analyticsGeneration = setAnalyticsLoading(),
) {
  try {
    const {
      sentryDsn,
      sentryEnvironment,
      posthogKey,
      posthogHost,
      asrEnabled,
      asrProvider,
      publicSharingEnabled,
      memoryEnabled,
      checkpointsEnabled,
    } = await client.json<{
      sentryDsn?: string
      sentryEnvironment?: string
      posthogKey?: string
      posthogHost?: string
      asrEnabled?: boolean
      asrProvider?: "volcengine" | "qwen"
      publicSharingEnabled?: boolean
      memoryEnabled?: boolean
      checkpointsEnabled?: boolean
    }>("GET", `${baseUrl.replace(/\/$/, "")}/api/config`)
    if (!isAnalyticsGenerationCurrent(analyticsGeneration)) return
    if (sentryDsn) {
      Sentry.init({
        dsn: sentryDsn,
        release: APP_VERSION,
        environment: sentryEnvironment || (import.meta.env.DEV ? "development" : "production"),
        integrations: [Sentry.browserTracingIntegration()],
        tracesSampleRate: 0.1,
      })
    }
    useRuntimeFeaturesStore.getState().setFeatures({
      asrEnabled: !!asrEnabled,
      asrProvider: asrProvider ?? "volcengine",
      publicSharingEnabled: !!publicSharingEnabled,
      memoryEnabled: !!memoryEnabled,
      checkpointsEnabled: !!checkpointsEnabled,
    })
    if (!posthogKey) {
      setAnalyticsDisabled(analyticsGeneration)
      return
    }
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
          if (!isAnalyticsGenerationCurrent(analyticsGeneration)) {
            resolve()
            return
          }
          const ph = (
            window as unknown as {
              posthog?: {
                capture: (name: string, props?: Record<string, unknown>) => void
                init: (key: string, config: object) => void
              }
            }
          ).posthog
          if (!ph) {
            setAnalyticsDisabled(analyticsGeneration)
            resolve()
            return
          }
          try {
            ph.init(posthogKey, {
              api_host: apiHost,
              person_profiles: "identified_only",
              disable_session_recording: true,
              capture_pageview: false,
              capture_pageleave: false,
              autocapture: false,
            })
            setAnalyticsClient(ph, analyticsGeneration)
          } catch {
            setAnalyticsDisabled(analyticsGeneration)
          }
          resolve()
        }
        script.onerror = () => {
          setAnalyticsDisabled(analyticsGeneration)
          resolve()
        }
        document.head.appendChild(script)
      })
    }
  } catch {
    setAnalyticsDisabled(analyticsGeneration)
    // 配置加载失败不影响主流程
  }
}

const initialAnalyticsGeneration = setAnalyticsLoading()
waitForConfig()
  .then(() => {
    void loadRuntimeConfig(currentBackendUrl, initialAnalyticsGeneration)
    // 放在配置就绪后：版本检查要走 BladeClient，需要 baseUrl 已确定
    void checkForAppUpdate()
  })
  .finally(() => {
    useConfigStore.subscribe((state) => {
      const nextUrl = resolveBackendUrl(state.backendUrl)
      if (nextUrl === currentBackendUrl) return
      applyBackendUrl(nextUrl)
      void loadRuntimeConfig(nextUrl)
    })
  })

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

async function mountApp() {
  await initializePlatformEndpoints()
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BladeClientProvider client={client}>
        <AuthQueryClientProvider>
          <AppCrashBoundary>
            <App />
          </AppCrashBoundary>
          <AppToaster />
        </AuthQueryClientProvider>
      </BladeClientProvider>
    </StrictMode>,
  )

  if (import.meta.env.DEV) {
    void import("@/agent/devtools/bridge-devtools").then((m) => {
      m.mountBridgeDevtools()
    })
  }
}

void mountApp()
