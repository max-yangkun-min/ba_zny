import {
  attachClientToStores,
  BladeClientProvider,
  bootstrapBladeClient,
  useRuntimeFeaturesStore,
} from "#blade-agent-ui"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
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
  const client = bootstrapBladeClient({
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
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

  // socket 的连接/重连/重订阅/is_running 自愈完全由 装配层的 AgentSocket 自管。
  // token 缓存刷新绝不触发 reconnect()——那会强制 disconnect+connect，任务/绑定期间状态频繁
  // 广播时反复掐断连接，导致流式中断、"发送中"丢失、错过 chat:end 而卡在"运行中 + 停止按钮"。
  //（回归自 43b0c16f 的行为）
  // 有两种情况需要重建 socket bridge（destroy 旧 socket + 新建），其余（普通 token 刷新）绝不动
  // socket，避免任务/绑定期间反复掐断连接导致流式中断：
  // 1) 服务器地址真的变了：setBaseUrl 只会断开并清空 client 自己的 socket 引用，已有的
  //    AgentSocket 仍持有旧的、已断开无监听的 socket，不会迁移到新地址。必须重建（新地址造新
  //    socket），也就是重新走一遍 attachClientToStores 的 socket 替换路径。内置 Web 已下线
  //    后端地址选择，这里保留的是扩展自己的服务器配置能力。
  // 2) 登出/令牌被撤销（hasAuth 由 true 变 false）：AgentSocket 只在连接时解析一次 token，光刷新
  //    缓存 token 不会让已建立的 Socket.IO 失效，侧边栏会继续以上一个用户身份收会话事件。重建时
  //    新 AgentSocket 无 token → 不连接，同时 destroy 掉旧的已鉴权连接。
  // 两者都是罕见的刻意操作，不会重蹈频繁 reconnect 的覆辙。
  let prevHasAuth = state.hasAuth
  subscribeExtensionStateChanged(() => {
    void getExtensionState().then(async (nextState) => {
      // setBaseUrl 内部会归一化地址（去尾斜杠等）并仅在真的变化时更新 options.baseUrl。用它前后
      // 的 options.baseUrl 判断"是否真的换了地址"，而不是拿原始 serverUrl 跟已归一化的 baseUrl
      // 比——后者在 URL 带尾斜杠时每次状态广播都会误判为换地址，进而每次都重建 AgentSocket，
      // 反而重蹈频繁 reconnect 掐断流式的覆辙。只有确实换地址才重建 socket bridge。
      const prevBaseUrl = client.options.baseUrl
      client.setBaseUrl(nextState.serverUrl)
      // 必须先刷新缓存 token（登出/令牌被撤销时置空、登录后写入新 token），再决定是否重建 socket。
      // 否则：登出重建时新 AgentSocket 会解析到尚未清掉的旧 token 而以上一个用户身份重连；登录重建
      // 时又会解析不到刚拿到的 token 而不连接。
      await refreshExtensionAccessToken(false).catch(() => null)
      // 任一 auth 转变都要重建 socket bridge：首条消息由后台发送，
      // 不会触发侧栏 AgentSocket 的惰性 _ensureConnected。登出态
      // 打开侧边栏时 socket 无 token、autoConnect:false；登录后若不重建，socket 永不连接，侧边栏会漏掉
      // chat:start/patch/end 直到重载。登出转变则要 destroy 旧的已鉴权连接。auth 转变是罕见的刻意
      // 操作，不会重蹈普通 token 刷新频繁 reconnect 的覆辙。
      if (client.options.baseUrl !== prevBaseUrl || prevHasAuth !== nextState.hasAuth) {
        attachClientToStores(client)
      }
      prevHasAuth = nextState.hasAuth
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
