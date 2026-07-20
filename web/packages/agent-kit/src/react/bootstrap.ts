import { BladeClient, type BladeClientOptions } from "../client"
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

let bootstrappedClient: BladeClient | null = null
let detachHostBridgeListener: (() => void) | null = null
let detachBaseUrlChangeListener: (() => void) | null = null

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
    const state = (store as { getState: () => { setClient: (client: BladeClient) => void } }).getState()
    state.setClient(client)
  }
  bridgeSocketEvents(client, stores)
  detachBaseUrlChangeListener?.()
  detachBaseUrlChangeListener = client.onBaseUrlChange(() => {
    if (client.options.token === undefined) {
      useAuthStore.setState({
        token: null,
        socketAuthToken: null,
        user: null,
        error: null,
      })
    }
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

export function bootstrapBladeClient(options: BladeClientOptions = {}): BladeClient {
  const client = new BladeClient(withStoreAuth(options))
  if (options.token === undefined) {
    client._attachStoreRestTokenResolver(() => useAuthStore.getState().token)
    client._attachStoreSocketTokenResolver(() => {
      const auth = useAuthStore.getState()
      return auth.token ?? auth.socketAuthToken
    })
  }
  attachClientToStores(client)
  bootstrappedClient = client
  return client
}

export function getBootstrappedClient(): BladeClient {
  if (!bootstrappedClient) {
    throw new Error("bootstrapBladeClient() must be called before any SDK usage")
  }
  return bootstrappedClient
}

function withStoreAuth(options: BladeClientOptions): BladeClientOptions {
  if (options.token !== undefined) {
    return options
  }
  return {
    ...options,
    onRefreshSuccess: async () => {
      await options.onRefreshSuccess?.()
      useAuthStore.setState({ token: null })
    },
  }
}
