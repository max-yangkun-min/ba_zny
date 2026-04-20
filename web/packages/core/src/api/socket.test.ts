import { describe, expect, it, vi } from "vitest"

type AuthState = {
  token: string | null
  user: { id: string } | null
}

async function loadSocketModule(authState: AuthState) {
  vi.resetModules()

  const connect = vi.fn()
  const disconnect = vi.fn()
  const removeAllListeners = vi.fn()
  const on = vi.fn().mockReturnThis()
  const off = vi.fn().mockReturnThis()
  const emit = vi.fn().mockReturnThis()
  const managerOn = vi.fn()
  const managerOff = vi.fn()
  const markConnecting = vi.fn()
  const markDisconnected = vi.fn()
  const setOnSessionChange = vi.fn()

  vi.doMock("socket.io-client", () => ({
    io: vi.fn(() => ({
      connect,
      disconnect,
      emit,
      id: undefined,
      io: {
        off: managerOff,
        on: managerOn,
      },
      off,
      on,
      removeAllListeners,
      timeout: vi.fn(() => ({ emit: vi.fn() })),
    })),
  }))

  vi.doMock("../stores/auth-store", () => ({
    useAuthStore: {
      getState: () => authState,
    },
  }))
  vi.doMock("../stores/background-store", () => ({
    useBackgroundStore: { getState: () => ({ upsertTasks: vi.fn() }) },
  }))
  vi.doMock("../stores/card-state-store", () => ({
    useCardStateStore: { getState: () => ({ upsertArtifact: vi.fn(), clearToolArtifacts: vi.fn() }) },
  }))
  vi.doMock("../stores/chat-store", () => ({
    useChatStore: {
      getState: () => ({
        applyTurnPatch: vi.fn(),
        appendLegacyToolResult: vi.fn(),
        appendTextDelta: vi.fn(),
        clearPendingMessageId: vi.fn(),
        markStreamingStopped: vi.fn(),
        pushLegacyMessage: vi.fn(),
        removePendingMessage: vi.fn(),
        replaceMessages: vi.fn(),
        setStreaming: vi.fn(),
        upsertTurn: vi.fn(),
      }),
    },
  }))
  vi.doMock("../stores/connection-store", () => ({
    useConnectionStore: {
      getState: () => ({
        markConnected: vi.fn(),
        markConnecting,
        markDisconnected,
      }),
    },
  }))
  vi.doMock("../stores/runtime-store", () => ({
    useRuntimeStore: {
      getState: () => ({
        appendMessage: vi.fn(),
        endMessage: vi.fn(),
        setSessionStatus: vi.fn(),
        startMessage: vi.fn(),
      }),
    },
  }))
  vi.doMock("../stores/session-store", () => ({
    setOnSessionChange,
    useSessionStore: {
      getState: () => ({
        fetchSessions: vi.fn(),
        getSession: vi.fn(),
        setActiveSession: vi.fn(),
        setMode: vi.fn(),
        setSessionStatus: vi.fn(),
        subscribeToSession: vi.fn(),
      }),
    },
  }))
  vi.doMock("../stores/task-store", () => ({
    useTaskStore: { getState: () => ({ upsertTask: vi.fn() }) },
  }))
  vi.doMock("../stores/ui-bridge-store", () => ({
    useUiBridgeStore: { getState: () => ({ setMessages: vi.fn() }) },
  }))
  vi.doMock("../stores/ui-store", () => ({
    useUiStore: { getState: () => ({ openPreview: vi.fn(), setRightTab: vi.fn() }) },
  }))

  const module = await import("./socket")
  return {
    connect,
    markConnecting,
    markDisconnected,
    module,
    setOnSessionChange,
  }
}

describe("socket auth bootstrap", () => {
  it("connects immediately when cookie hydration finished before socket init", async () => {
    const { module, connect, markConnecting, markDisconnected, setOnSessionChange } =
      await loadSocketModule({
        token: null,
        user: { id: "cookie-user" },
      })

    module.initSocket("http://localhost:8020")

    expect(setOnSessionChange).toHaveBeenCalledTimes(1)
    expect(markConnecting).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(markDisconnected).not.toHaveBeenCalled()
  })
})
