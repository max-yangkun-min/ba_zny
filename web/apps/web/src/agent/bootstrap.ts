import { BladeClient, type BladeClientOptions } from "@blade-hq/agent-client"
import { attachHostBridgeListener } from "./lib/parent-bridge"
import {
  fetchSessionDetailForHub,
  invalidateHomeSidebarSessions,
  isSessionAccessRevoked,
  removeSessionFromCaches,
} from "./runtime/session-cache"
import { setSessionAuthedUrlBuilder } from "./runtime/session-effects"
import { sessionRegistry } from "./runtime/session-registry"
import { bridgeSocketEvents } from "./sockets/event-bridge"
import { useAnswerCallbackStore } from "./stores/answer-callback-store"
import { useAuthStore } from "./stores/auth-store"
import { useBackgroundStore } from "./stores/background-store"
import { useCardStateStore } from "./stores/card-state-store"
import { useConnectionStore } from "./stores/connection-store"
import { useGisStore } from "./stores/gis-store"
import { useRuntimeFeaturesStore } from "./stores/runtime-features-store"
import { useSessionStore } from "./stores/session-store"
import { useUiBridgeStore } from "./stores/ui-bridge-store"
import { useUiStore } from "./stores/ui-store"

// 第一方装配层：apps/web 的核心链路（REST、Socket、会话）吃公共 SDK
// @blade-hq/agent-client。会话运行时由 client.hub（SessionHub / AgentSession）提供，
// 经 runtime/session-registry 持有；非会话的产品事件由 sockets/event-bridge.ts 路由。

let bootstrappedClient: BladeClient | null = null
let detachHostBridgeListener: (() => void) | null = null
let detachSocketReplacedListener: (() => void) | null = null

const stores = {
  answerCallback: useAnswerCallbackStore,
  auth: useAuthStore,
  background: useBackgroundStore,
  cardState: useCardStateStore,
  connection: useConnectionStore,
  gis: useGisStore,
  runtimeFeatures: useRuntimeFeaturesStore,
  session: useSessionStore,
  ui: useUiStore,
  uiBridge: useUiBridgeStore,
}

let attachedClient: BladeClient | null = null

/**
 * 把 client 接到内置 Web 的运行时与各 store 上。
 *
 * 对同一个 client 再次调用（浏览器扩展在登录身份或服务器地址变化时这样做）表示身份 / 后端边界变了：
 * 旧身份的会话实例、状态订阅和已鉴权的 socket 连接都要作废，新的产品事件路由按新凭证决定要不要连。
 */
export function attachClientToStores(client: BladeClient): void {
  if (attachedClient) {
    // 换了 client（新对象）时旧 client 的会话与已鉴权连接同样要作废，否则会留在后台继续收事件。
    attachedClient.hub.disposeAll()
    attachedClient.hub.disconnect()
    sessionRegistry.reset()
  }
  attachedClient = client
  for (const store of Object.values(stores)) {
    const state = (
      store as { getState: () => { setClient?: (client: BladeClient) => void } }
    ).getState()
    state.setClient?.(client)
  }
  // 内置 Web 从不恢复历史指令（多一次请求）；会话详情与页面共用 React Query 缓存。
  client.hub.configure({
    restoreHistoricalCommands: false,
    fetchSessionInfo: fetchSessionDetailForHub,
  })
  sessionRegistry.attach(client)
  // 会话已被删除或不再有权访问（403 / 404）：移出会话缓存，当前正看着它就回到新对话，
  // 不停在一个空白会话上。其它失败（网络等）保留在原处，重新进入会重试。
  sessionRegistry.onBootstrapError((sessionId, error) => {
    if (!isSessionAccessRevoked(error)) return
    removeSessionFromCaches(sessionId)
    invalidateHomeSidebarSessions()
    const sessionStore = useSessionStore.getState()
    if (sessionStore.activeSessionId !== sessionId) return
    sessionStore.clearActiveSession()
    if (typeof window !== "undefined" && window.location.pathname === `/chat/${sessionId}`) {
      window.history.replaceState(window.history.state, "", "/chat")
      window.dispatchEvent(new PopStateEvent("popstate"))
    }
  })
  setSessionAuthedUrlBuilder((path) => client.buildAuthedUrl(path))
  bridgeSocketEvents(client)
  // setBaseUrl 换 socket 实例后必须重新桥接产品事件，否则实时事件静默丢失（会话事件由 Hub 自己重绑）
  detachSocketReplacedListener?.()
  detachSocketReplacedListener = client.onSocketReplaced(() => {
    // setBaseUrl 已在 Hub 里作废了全部会话；登记表里的旧实例一并清掉，挂着的界面会重新持有。
    sessionRegistry.reset()
    bridgeSocketEvents(client)
  })
  detachHostBridgeListener?.()
  detachHostBridgeListener = attachHostBridgeListener(() => {
    const activeSessionId = useSessionStore.getState().activeSessionId
    return {
      sessionId: activeSessionId,
      activeSessionId,
      isStreaming: sessionRegistry.get(activeSessionId)?.getState().isStreaming ?? false,
    }
  })
}

export function bootstrapBladeClient(options: BladeClientOptions): BladeClient {
  // 第一方 token 语义：REST 优先 cookie（token 为 null 时走 cookie 会话），
  // Socket 可用 cookie 换得的短期令牌。默认从 auth-store 动态读取；
  // 浏览器扩展等宿主可传入自己的 token resolver 覆盖。
  const client = new BladeClient({
    token: () => useAuthStore.getState().token,
    socketToken: () => {
      const auth = useAuthStore.getState()
      return auth.token ?? auth.socketAuthToken
    },
    onRefreshSuccess: async () => {
      useAuthStore.setState({ token: null })
    },
    ...options,
  })
  // 先登记 client 再接线：attachClientToStores 链路里通过 getClient() 取
  // bootstrappedClient 的逻辑（如用户偏好加载）否则会拿到未初始化异常。
  bootstrappedClient = client
  attachClientToStores(client)
  return client
}

export function getBootstrappedClient(): BladeClient {
  if (!bootstrappedClient) {
    throw new Error("bootstrapBladeClient() must be called before any SDK usage")
  }
  return bootstrappedClient
}
