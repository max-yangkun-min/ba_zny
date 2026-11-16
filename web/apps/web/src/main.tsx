import { useEditorStore } from "@/stores/editor-store"
import * as Sentry from "@sentry/react"
import {
  BladeClientProvider,
  bootstrapBladeClient,
  getSocket,
  resolveEffectiveTheme,
  useRuntimeFeaturesStore,
  useUiStore,
} from "@/agent"
import {
  AuthQueryClientProvider,
  getActiveQueryClient,
} from "@/agent/lib/auth-query-cache"
import "@/agent/cards/register"
import { holdSocketConnection } from "@/agent/sockets/startup-connection-gate"
import { QueryClient } from "@tanstack/react-query"
import { lazy, Suspense, StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { App } from "./App"
import { Router, Route } from "wouter"
import { isConnectorAuthFrame, receiveConnectorFrameIdentity, connectorFrameClientOptions, getConnectorAuthBasePath } from "./lib/connector-auth-frame"
import "./app.css"
import { AppCrashBoundary } from "./components/common/AppCrashBoundary"
import { appDevBoardProjectQueryKey } from "./components/layout/app-dev-board-project"
import { startAppBootstrap } from "./lib/bootstrap-app"
import { registerStaleChunkReload } from "./lib/stale-chunk-reload"
import { APP_VERSION } from "./lib/app-version"
import { setupNativeShell } from "./lib/native-shell"
import { isDesktopClient, usesCustomTitleBar } from "./agent/lib/desktop-bridge"
import { initializePlatformEndpoints } from "./lib/platform-endpoints"
import { queryKeys } from "./lib/query-keys"

registerStaleChunkReload()

// 原生壳内：长时间后台后回前台重载，避免一直挂在旧版前端。浏览器里是空操作
setupNativeShell()

// Only frameless hosts need space for the Web title bar.
// 在首次渲染前同步判定，避免普通浏览器/桌面客户端两种形态之间出现一帧闪烁。
if (usesCustomTitleBar()) {
  document.documentElement.setAttribute("data-desktop", "")
}

// 内置 Web 固定连接当前站点的后端：地址就是同源，没有可选、可覆盖的入口。
// 开发者要换代理目标在 Vite 进程侧决定（见 vite.config.ts），浏览器始终请求同源。
//
// 先扣住启动连接：构造器只登记「需要连接」，等 lib/bootstrap-app.ts 确认身份后再连，
// 避免用 localStorage 里的旧 token 连一次、认证完成又重连一次。
holdSocketConnection()

// staleTime 30 秒：同一份数据在 30 秒内重新挂载不再重拉。由 socket 事件维护新鲜度的查询
// 不靠这个默认值，见 lib/query-keys.ts 的 SOCKET_MAINTAINED。
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } },
})

;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

const connectorBasePath = getConnectorAuthBasePath(window.location.pathname)
const client = bootstrapBladeClient({ baseUrl: connectorBasePath === null ? "" : `${window.location.origin}${connectorBasePath}`, ...(isConnectorAuthFrame ? connectorFrameClientOptions() : {}) })
const connectorIdentity = isConnectorAuthFrame ? receiveConnectorFrameIdentity().then((token) => { client.setToken(token); return "" }).catch((error) => error instanceof Error ? error.message : "登录入口无效，请从连接器设置重新打开") : null
const ConnectorFramePage = lazy(() => import("./pages/ConnectorAuthorizationPage").then((module) => ({ default: module.ConnectorAuthorizationPage })))
function ConnectorFrameEntry() {
 const [ready,setReady]=useState(false)
 const [failure,setFailure]=useState("")
 useEffect(() => { let disposed=false; connectorIdentity?.then((error) => {if(!disposed){if(error)setFailure(error);else setReady(true)}});return()=>{disposed=true} },[])
 if(failure)return <main role="alert" className="p-4">{failure}</main>
 return ready ? <Suspense fallback={<p>正在准备登录页面…</p>}><Router base={getConnectorAuthBasePath(window.location.pathname) ?? ""}><Route path="/connector-auth/:name" component={ConnectorFramePage} /></Router></Suspense> : <p>正在确认登录身份…</p>
}
getSocket().setStreamTokens(true)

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
    void getActiveQueryClient().invalidateQueries({
      queryKey: queryKeys.sessions.skillInfo(sessionId),
    })
  }
})

async function loadRuntimeConfig() {
  try {
    const {
      sentryDsn,
      sentryEnvironment,
      asrEnabled,
      asrProvider,
      publicSharingEnabled,
      memoryEnabled,
      checkpointsEnabled,
      navTabs,
      hubEnabled,
      osEnabled,
      siteVisitsVisible,
      siteNotice,
    } = await client.json<{
      sentryDsn?: string
      sentryEnvironment?: string
      asrEnabled?: boolean
      asrProvider?: "volcengine" | "qwen"
      publicSharingEnabled?: boolean
      memoryEnabled?: boolean
      checkpointsEnabled?: boolean
      navTabs?: Array<{
        id: string
        visible?: boolean
        name?: string
        icon?: string
        open_mode?: string
        url?: string
      }>
      hubEnabled?: boolean
      osEnabled?: boolean
      siteVisitsVisible?: boolean
      siteNotice?: {
        enabled?: boolean
        title?: string
        body?: string
        notice_id?: string
      }
    }>("GET", "/api/config")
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
      navTabs: Array.isArray(navTabs) ? navTabs : [],
      hubEnabled: !!hubEnabled,
      osEnabled: !!osEnabled,
      siteVisitsVisible: !!siteVisitsVisible,
      siteNotice: {
        enabled: !!siteNotice?.enabled,
        title: siteNotice?.title ?? "",
        body: siteNotice?.body ?? "",
        notice_id: siteNotice?.notice_id ?? "",
      },
    })
  } catch {
  }
}

if (!isConnectorAuthFrame) {
 void startAppBootstrap()
 void loadRuntimeConfig()
 void initializePlatformEndpoints()
}

const OVERSIZED_FILE_TOASTER_ID = "oversized-file-toast"

function AppToaster() {
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  const desktop = isDesktopClient()
  const offset = desktop ? { top: 52 } : undefined

  return (
    <>
      <Toaster
        closeButton
        position="top-right"
        offset={offset}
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

function mountApp() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BladeClientProvider client={client}>
        <AuthQueryClientProvider>
          <AppCrashBoundary>
            {isConnectorAuthFrame ? <ConnectorFrameEntry /> : connectorBasePath === null ? <App /> : <Router base={connectorBasePath}><App /></Router>}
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

mountApp()
