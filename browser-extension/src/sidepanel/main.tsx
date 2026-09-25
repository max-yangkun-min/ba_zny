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

  // 实时连接的重连、重订阅由 client 自管。普通令牌刷新绝不主动断开重连——任务与绑定期间
  // 状态频繁广播，反复掐断连接会让流式中断、错过结束事件而卡在「运行中」（回归自 43b0c16f）。
  // 只有两种刻意操作要处理：
  // 1) 服务器地址真的变了：setBaseUrl 会释放旧后端的会话、换掉底层连接（地址归一化后比较，
  //    带尾斜杠的地址不会每次广播都被当成换地址）。
  // 2) 登出 / 令牌被撤销（hasAuth 由 true 变 false）：连接只在建立时带一次令牌，已鉴权的连接要
  //    断开，否则侧栏会继续以上一个用户身份收会话事件。登录后打开会话时连接按新令牌重新建立。
  let prevHasAuth = state.hasAuth
  subscribeExtensionStateChanged(() => {
    void getExtensionState().then(async (nextState) => {
      const prevBaseUrl = client.options.baseUrl
      client.setBaseUrl(nextState.serverUrl)
      // 先刷新缓存令牌（登出时置空、登录后写入新令牌），再处理连接。
      await refreshExtensionAccessToken(false).catch(() => null)
      if (prevHasAuth !== nextState.hasAuth || client.options.baseUrl !== prevBaseUrl) {
        // 输入框按 client 缓存的清单（模型、技能菜单等）属于旧身份或旧后端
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
