import { BladeClient, type BladeClientOptions } from "@blade-hq/agent-client"
import { attachHostBridgeListener } from "./lib/parent-bridge"
import { bridgeSocketEvents } from "./sockets/event-bridge"
import { useAnswerCallbackStore } from "./stores/answer-callback-store"
import { useAuthStore } from "./stores/auth-store"
import { useBackgroundStore } from "./stores/background-store"
import { useCardStateStore } from "./stores/card-state-store"
import { useChatStore } from "./stores/chat-store"
import { useConnectionStore } from "./stores/connection-store"
import { useGisStore } from "./stores/gis-store"
import { useRuntimeFeaturesStore } from "./stores/runtime-features-store"
import { useRuntimeStore } from "./stores/runtime-store"
import { useSessionStore } from "./stores/session-store"
import { useTaskStore } from "./stores/task-store"
import { useUiBridgeStore } from "./stores/ui-bridge-store"
import { useUiStore } from "./stores/ui-store"

// 第一方装配层：apps/web 的核心链路（REST、Socket、会话）吃公共 SDK
// @blade-hq/agent-client；本文件把 client 装到各业务 store 上，
// 并把 socket 事件桥接进第一方状态（见 sockets/event-bridge.ts）。

let bootstrappedClient: BladeClient | null = null
let detachHostBridgeListener: (() => void) | null = null
let detachSocketReplacedListener: (() => void) | null = null

const stores = {
  answerCallback: useAnswerCallbackStore,
  auth: useAuthStore,
  background: useBackgroundStore,
  cardState: useCardStateStore,
  chat: useChatStore,
  connection: useConnectionStore,
  gis: useGisStore,
  runtime: useRuntimeStore,
  runtimeFeatures: useRuntimeFeaturesStore,
  session: useSessionStore,
  task: useTaskStore,
  ui: useUiStore,
  uiBridge: useUiBridgeStore,
}

export function attachClientToStores(client: BladeClient): void {
  for (const store of Object.values(stores)) {
    const state = (
      store as { getState: () => { setClient?: (client: BladeClient) => void } }
    ).getState()
    state.setClient?.(client)
  }
  bridgeSocketEvents(client, stores)
  // setBaseUrl 换 socket 实例后必须重新桥接，否则实时事件静默丢失
  detachSocketReplacedListener?.()
  detachSocketReplacedListener = client.onSocketReplaced(() => {
    bridgeSocketEvents(client, stores)
  })
  detachHostBridgeListener?.()
  detachHostBridgeListener = attachHostBridgeListener(() => {
    const activeSessionId = useSessionStore.getState().activeSessionId
    return {
      sessionId: activeSessionId,
      activeSessionId,
      isStreaming: activeSessionId
        ? (useChatStore.getState().isStreaming[activeSessionId] ?? false)
        : false,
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
