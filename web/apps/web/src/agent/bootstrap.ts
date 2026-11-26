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
import { useAuthStore } from "./stores/auth-store"
import { useBackgroundStore } from "./stores/background-store"
import { useCardStateStore } from "./stores/card-state-store"
import { useConnectionStore } from "./stores/connection-store"
import { useGisStore } from "./stores/gis-store"
import { useRuntimeFeaturesStore } from "./stores/runtime-features-store"
import { useSessionStore } from "./stores/session-store"
import { useUiStore } from "./stores/ui-store"


let bootstrappedClient: BladeClient | null = null
let detachHostBridgeListener: (() => void) | null = null
let detachSocketReplacedListener: (() => void) | null = null

const stores = {
  auth: useAuthStore,
  background: useBackgroundStore,
  cardState: useCardStateStore,
  connection: useConnectionStore,
  gis: useGisStore,
  runtimeFeatures: useRuntimeFeaturesStore,
  session: useSessionStore,
  ui: useUiStore,
}

let attachedClient: BladeClient | null = null

export function attachClientToStores(client: BladeClient): void {
  if (attachedClient) {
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
  client.hub.configure({
    restoreHistoricalCommands: false,
    fetchSessionInfo: fetchSessionDetailForHub,
  })
  sessionRegistry.attach(client)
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
  detachSocketReplacedListener?.()
  detachSocketReplacedListener = client.onSocketReplaced(() => {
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
    browserSession: options.token === undefined ? {
      epoch: () => {
        const auth = useAuthStore.getState()
        return auth.user && !auth.loggingOut ? auth.authEpoch : null
      },
      userId: () => useAuthStore.getState().user?.id,
      changed: () => useAuthStore.getState().endBrowserLogin("changed"),
      expired: () => useAuthStore.getState().endBrowserLogin("expired"),
      socketVerified: (user) => {
        useAuthStore.setState({ socketAuthToken: user.token })
        client.hub.reconnect()
      },
    } : undefined,
    ...options,
  })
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
