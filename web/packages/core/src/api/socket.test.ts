import { describe, expect, it, vi } from "vitest"

type AuthState = {
  token: string | null
  user: { id: string } | null
}

async function loadSocketModule(
  authState: AuthState,
  {
    sessions = [],
    messages = {},
  }: {
    sessions?: Array<{ id: string; status?: string }>
    messages?: Record<string, Array<{ tool_calls?: Array<{ status?: string }> }>>
  } = {},
) {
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
  const addUserMessage = vi.fn()
  const setStreaming = vi.fn()
  const setAskAnswers = vi.fn()
  const addEvent = vi.fn()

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
        addUserMessage,
        askAnswers: {},
        applyTurnPatch: vi.fn(),
        appendLegacyToolResult: vi.fn(),
        appendTextDelta: vi.fn(),
        clearPendingMessageId: vi.fn(),
        messages,
        markStreamingStopped: vi.fn(),
        pushLegacyMessage: vi.fn(),
        removePendingMessage: vi.fn(),
        replaceMessages: vi.fn(),
        setAskAnswers,
        setStreaming,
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
        addEvent,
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
        sessions,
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
    addEvent,
    addUserMessage,
    setAskAnswers,
    setStreaming,
    emit,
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

  it("skips optimistic root user message when sending askuser answers", async () => {
    const {
      module,
      addEvent,
      addUserMessage,
      setAskAnswers,
      setStreaming,
    } = await loadSocketModule(
      {
        token: null,
        user: { id: "cookie-user" },
      },
      {
        sessions: [{ id: "session-1", status: "waiting_for_input" }],
      },
    )

    module.initSocket("http://localhost:8020")
    module.getSocket().send("session-1", "A-001", "executing", {
      tool_call_id: "ask-1",
      selections: {},
      custom: { 0: "A-001" },
    })

    expect(addUserMessage).not.toHaveBeenCalled()
    expect(addEvent).not.toHaveBeenCalled()
    expect(setStreaming).toHaveBeenCalledWith("session-1", true)
    expect(setAskAnswers).toHaveBeenCalledTimes(1)
  })

  it("skips optimistic root user message when session is waiting for child answer", async () => {
    const { module, addEvent, addUserMessage, setStreaming } = await loadSocketModule(
      {
        token: null,
        user: { id: "cookie-user" },
      },
      {
        sessions: [{ id: "session-1", status: "waiting_for_input" }],
        messages: {
          "session-1": [
            {
              tool_calls: [{ status: "awaiting_answer" }],
            },
          ],
        },
      },
    )

    module.initSocket("http://localhost:8020")
    module.getSocket().send("session-1", "A-001")

    expect(addUserMessage).not.toHaveBeenCalled()
    expect(addEvent).not.toHaveBeenCalled()
    expect(setStreaming).toHaveBeenCalledWith("session-1", true)
  })

  it("includes model override in chat send payload", async () => {
    const { module, emit } = await loadSocketModule({
      token: null,
      user: { id: "cookie-user" },
    })

    module.initSocket("http://localhost:8020")
    module.getSocket().send("session-1", "hello", "executing", undefined, {
      model: "qwen3",
    })

    expect(emit).toHaveBeenCalledWith("chat:send", expect.objectContaining({
      model: "qwen3",
      session_id: "session-1",
    }))
  })
})
