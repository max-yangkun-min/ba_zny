import {
  attachClientToStores,
  BladeClientProvider,
  bootstrapBladeClient,
  getSocket,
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

  subscribeExtensionStateChanged(() => {
    void syncBladeClientConnection(client)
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

async function syncBladeClientConnection(client: ReturnType<typeof bootstrapBladeClient>) {
  const state = await getExtensionState()
  if (state.serverUrl !== client.options.baseUrl) {
    client.setBaseUrl(state.serverUrl)
    attachClientToStores(client)
  }
  const token = state.hasAuth ? await refreshExtensionAccessToken(false).catch(() => null) : null
  try {
    if (token) {
      getSocket().reconnect()
    } else {
      getSocket().disconnect()
    }
  } catch {}
}

boot().catch((error) => {
  const root = document.getElementById("root")
  if (root) {
    root.textContent = error?.message || "浏览器助手启动失败"
  }
})
