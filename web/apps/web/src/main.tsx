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
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { App } from "./App"
import "./app.css"
import { AppCrashBoundary } from "./components/common/AppCrashBoundary"
import { appDevBoardProjectQueryKey } from "./components/layout/app-dev-board-project"
import { startAppBootstrap } from "./lib/bootstrap-app"
import { registerStaleChunkReload } from "./lib/stale-chunk-reload"
import { APP_VERSION } from "./lib/app-version"
import { setupNativeShell } from "./lib/native-shell"
import { isDesktopClient } from "./agent/lib/desktop-bridge"
import { initializePlatformEndpoints } from "./lib/platform-endpoints"
import { queryKeys } from "./lib/query-keys"
import { useRenderModeStore } from "./stores/render-mode-store"

// 发版后旧标签页导航到新 chunk 会 404，静默刷新一次拿到新版本
registerStaleChunkReload()

// 原生壳内：长时间后台后回前台重载，避免一直挂在旧版前端。浏览器里是空操作
setupNativeShell()

// 桌面客户端内给 <html> 加 data-desktop：app.css 据此给自绘标题栏让出顶部留白。
// 在首次渲染前同步判定，避免普通浏览器/桌面客户端两种形态之间出现一帧闪烁。
if (isDesktopClient()) {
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

const client = bootstrapBladeClient({ baseUrl: "" })
getSocket().setStreamTokens(useRenderModeStore.getState().renderMode !== "lite")

useRenderModeStore.subscribe((state, previous) => {
  if (state.renderMode === previous.renderMode) return
  getSocket().setStreamTokens(state.renderMode !== "lite")
})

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
  // SKILL.md 的内容缓存（["session-file", ...]）已由 event-bridge 失效；技能资源由后端从它解析，一起刷新。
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
    })
  } catch {
    // 配置加载失败不影响主流程
  }
}

// 启动协调：确认身份 → 放行 socket 连接 → 并行预取资料与页面模块。
// 幂等，且不挂在组件生命周期上——StrictMode 的挂载/清理取消不了它。
void startAppBootstrap()

// 运行期配置与平台服务表都是后台任务：拿不到只是少了对应入口，不该让挂载等它们。
void loadRuntimeConfig()
void initializePlatformEndpoints()

const OVERSIZED_FILE_TOASTER_ID = "oversized-file-toast"

function AppToaster() {
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  // 桌面客户端里 sonner 默认贴顶，会被 36px 自绘标题栏盖住；下移一条标题栏高度。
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

mountApp()
