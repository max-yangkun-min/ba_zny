import {
  BladeClientProvider,
  bootstrapBladeClient,
  useRuntimeFeaturesStore,
} from "@blade-hq/agent-kit/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { SidePanelApp } from "./SidePanelApp"
import {
  getCachedExtensionAccessToken,
  getExtensionState,
  refreshExtensionAccessToken,
  subscribeExtensionStateChanged,
} from "./extension-chat-adapter"
import "./sidepanel-app.css"

async function boot() {
  const state = await getExtensionState()
  await refreshExtensionAccessToken(false).catch(() => null)
  const client = bootstrapBladeClient({
    baseUrl: state.serverUrl,
    token: () => getCachedExtensionAccessToken(),
    onRefreshSuccess: async () => {
      await refreshExtensionAccessToken(true)
    },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

  // socket 的连接/重连/重订阅/is_running 自愈完全由 agent-kit 的 AgentSocket 自管。
  // 这里只在地址变化时切 baseUrl、并保持 token 缓存新鲜；绝不主动 reconnect()——那会
  // 强制 disconnect+connect，任务/绑定期间状态频繁广播时反复掐断连接，导致流式中断、
  // "发送中"丢失、错过 chat:end 而卡在"运行中 + 停止按钮"。（回归自 43b0c16f 的行为）
  subscribeExtensionStateChanged(() => {
    void getExtensionState().then((nextState) => {
      if (nextState.serverUrl !== client.options.baseUrl) {
        client.setBaseUrl(nextState.serverUrl)
      }
      void refreshExtensionAccessToken(false).catch(() => null)
    })
  })

  useRuntimeFeaturesStore.getState().setFeatures({
    asrEnabled: false,
    asrProvider: "volcengine",
    publicSharingEnabled: false,
    memoryEnabled: false,
    checkpointsEnabled: false,
  })

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BladeClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <SidePanelApp />
          <Toaster closeButton richColors position="top-right" />
        </QueryClientProvider>
      </BladeClientProvider>
    </StrictMode>,
  )
}

boot().catch((error) => {
  const root = document.getElementById("root")
  if (root) {
    root.textContent = error?.message || "浏览器助手启动失败"
  }
})
