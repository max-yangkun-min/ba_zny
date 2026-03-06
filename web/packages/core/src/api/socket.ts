import { type Socket, io } from "socket.io-client"
import { useAuthStore } from "../stores/auth-store"
import { useChatStore } from "../stores/chat-store"
import { setOnSessionChange, useSessionStore } from "../stores/session-store"
import { useTaskStore } from "../stores/task-store"

class AgentSocket {
  private socket: Socket
  private subscribedSession: string | null = null

  constructor(backendUrl: string) {
    this.socket = io(backendUrl, {
      transports: ["websocket"],
      autoConnect: false,
      auth: (cb) => {
        const token = useAuthStore.getState().token
        cb(token ? { token } : {})
      },
    })
    this._bindStoreHandlers()
    // Wire session changes to socket subscriptions
    setOnSessionChange((sessionId) => this.subscribe(sessionId))
    // Only connect if token is available
    if (useAuthStore.getState().token) {
      this.socket.connect()
    }

    // Debug connection status; re-subscribe active session on reconnect
    this.socket.on("connect", () => {
      console.log("[agent-socket] connected, id:", this.socket.id)
      if (this.subscribedSession) {
        this.socket.emit("session:subscribe", { session_id: this.subscribedSession })
      }
    })
    this.socket.on("connect_error", (err) =>
      console.error("[agent-socket] connect_error:", err.message),
    )
    this.socket.on("disconnect", (reason) => console.log("[agent-socket] disconnected:", reason))
  }

  private _bindStoreHandlers() {
    const s = this.socket

    s.on("llm:content:delta", (data: { content: string }) => {
      if (this.subscribedSession) {
        useChatStore.getState().appendDelta(this.subscribedSession, data.content)
      }
    })

    s.on("llm:thinking:delta", (data: { content: string }) => {
      if (this.subscribedSession) {
        useChatStore.getState().appendReasoningDelta(this.subscribedSession, data.content)
      }
    })

    s.on(
      "llm:tool_call:created",
      (data: { id: string; index: number; function: { name: string; arguments: string } }) => {
        if (this.subscribedSession) {
          useChatStore.getState().addPendingToolCall(this.subscribedSession, data)
        }
      },
    )

    s.on(
      "tool:result:done",
      (data: { tool_call_id: string; function: { name: string }; content: string }) => {
        if (this.subscribedSession) {
          useChatStore.getState().appendToolResult(this.subscribedSession, data)
        }
      },
    )

    s.on(
      "llm:response:done",
      (data: {
        role: string
        content?: string | null
        tool_calls?: { id: string; function: { name: string; arguments: string } }[]
      }) => {
        if (this.subscribedSession) {
          useChatStore.getState().finalizeAssistantMessage(this.subscribedSession, data)
        }
      },
    )

    s.on("chat:end", () => {
      if (this.subscribedSession) {
        useChatStore.getState().setStreaming(this.subscribedSession, false)
      }
    })

    s.on("task:updated", (data: { tasks: unknown[] }) => {
      if (this.subscribedSession) {
        // Trust server data shape here
        useTaskStore.getState().setTasks(this.subscribedSession, data.tasks as never[])
      }
    })

    s.on("session:status", (data: { session_id: string; status: string; intent?: string }) => {
      useSessionStore.getState().updateSessionStatus(data.session_id, data.status as never)
      if (data.intent) {
        useSessionStore.getState().updateSessionIntent(data.session_id, data.intent)
      }
    })

    s.on("system:error", (data: { message: string }) => {
      if (this.subscribedSession) {
        useChatStore.getState().addErrorMessage(this.subscribedSession, data.message)
      }
    })
  }

  subscribe(sessionId: string) {
    if (this.subscribedSession) {
      this.socket.emit("session:unsubscribe", { session_id: this.subscribedSession })
    }
    this.subscribedSession = sessionId
    this.socket.emit("session:subscribe", { session_id: sessionId })
  }

  unsubscribe() {
    if (this.subscribedSession) {
      this.socket.emit("session:unsubscribe", { session_id: this.subscribedSession })
      this.subscribedSession = null
    }
  }

  send(sessionId: string, message: string) {
    useChatStore.getState().addUserMessage(sessionId, message)
    useChatStore.getState().setStreaming(sessionId, true)
    this.socket.emit("chat:send", { session_id: sessionId, message })
  }

  stop(sessionId: string) {
    this.socket.emit("chat:stop", { session_id: sessionId })
  }

  reconnect() {
    this.socket.disconnect()
    this.socket.connect()
  }

  disconnect() {
    this.socket.disconnect()
  }
}

export let agentSocket: AgentSocket | null = null

export function initSocket(backendUrl: string) {
  agentSocket = new AgentSocket(backendUrl)
  return agentSocket
}

export function getSocket(): AgentSocket {
  if (!agentSocket) throw new Error("Socket not initialized. Call initSocket() first.")
  return agentSocket
}
