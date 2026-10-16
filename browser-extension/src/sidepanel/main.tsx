import { BladeClient } from "@blade-hq/agent-client"
import { resetInputCaches } from "@blade-hq/agent-react/internal"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { ChatSurfaceProvider } from "./chat-surface"
import { SidePanelApp } from "./SidePanelApp"
import {
  getCachedExtensionAccessToken,
  getExtensionState,
  sendBrowserCommand,
  refreshExtensionAccessToken,
  subscribeExtensionStateChanged,
} from "./extension-chat-adapter"
import "./sidepanel-app.css"

async function boot() {
  const state = await getExtensionState()
  await refreshExtensionAccessToken(false).catch(() => null)
  const client = new BladeClient({
    baseUrl: state.serverUrl,
    commandTransport: sendBrowserCommand,
    token: () => getCachedExtensionAccessToken(),
    onRefreshSuccess: async () => {
      await refreshExtensionAccessToken(true)
    },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })

  let prevHasAuth = state.hasAuth
  subscribeExtensionStateChanged(() => {
    void getExtensionState().then(async (nextState) => {
      const prevBaseUrl = client.options.baseUrl
      client.setBaseUrl(nextState.serverUrl)
      await refreshExtensionAccessToken(false).catch(() => null)
      if (prevHasAuth !== nextState.hasAuth || client.options.baseUrl !== prevBaseUrl) {
        resetInputCaches(client)
      }
      if (prevHasAuth && !nextState.hasAuth) {
        client.hub.disposeAll()
        client.hub.disconnect()
      }
      prevHasAuth = nextState.hasAuth
    })
  })

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ChatSurfaceProvider client={client}>
          <SidePanelApp />
          <Toaster closeButton richColors position="top-right" />
        </ChatSurfaceProvider>
      </QueryClientProvider>
    </StrictMode>,
  )
}

boot().catch((error) => {
  const root = document.getElementById("root")
  if (root) {
    root.textContent = error?.message || "浏览器助手启动失败"
  }
})
