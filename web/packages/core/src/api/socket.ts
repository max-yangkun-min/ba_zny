import { type Socket, io } from "socket.io-client"
import { contentPreview } from "../lib/chat"
import type { MessageContent } from "../schemas/message"
import { useAuthStore } from "../stores/auth-store"
import { useBackgroundStore } from "../stores/background-store"
import { useCardStateStore } from "../stores/card-state-store"
import { useChatStore } from "../stores/chat-store"
import { useRuntimeStore } from "../stores/runtime-store"
import { setOnSessionChange, useSessionStore } from "../stores/session-store"
import { useTaskStore } from "../stores/task-store"
import type { PreviewTarget } from "../stores/ui-store"
import { useUiStore } from "../stores/ui-store"
import { getAuthedUrl } from "./client"

type QueryClientLike = {
  invalidateQueries: (options: { queryKey: readonly unknown[] }) => Promise<unknown>
}

function invalidateSessionCheckpoints(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
}

function normalizeSocketUrl(backendUrl: string) {
  const normalizedUrl = backendUrl.trim().replace(/\/$/, "")

  if (normalizedUrl) {
    return normalizedUrl
  }

  if (typeof window !== "undefined") {
    return window.location.origin
  }

  return ""
}

class AgentSocket {
  private socket: Socket
  private subscribedSession: string | null = null
  private _pendingPlanYaml: Map<string, string> = new Map()

  constructor(backendUrl: string) {
    this.socket = io(normalizeSocketUrl(backendUrl), {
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

  private _resolveSessionId(data?: { session_id?: string | null }): string | null {
    return data?.session_id ?? this.subscribedSession
  }

  private _bindStoreHandlers() {
    const s = this.socket

    s.on("llm:content:delta", (data: { content: string; loop_name?: string; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useChatStore.getState().appendDelta(sessionId, data.content, data.loop_name)
      }
    })

    s.on("llm:thinking:delta", (data: { content: string; loop_name?: string; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useChatStore.getState().appendReasoningDelta(sessionId, data.content, data.loop_name)
      }
    })

    s.on(
      "llm:tool_call:created",
      (data: {
        id: string
        index: number
        loop_name?: string
        session_id?: string
        function: { name: string; arguments: string }
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (sessionId) {
          useChatStore.getState().addPendingToolCall(sessionId, data)
        }
      },
    )

    s.on(
      "tool:result:done",
      (data: {
        tool_call_id: string
        loop_name?: string
        session_id?: string
        function: { name: string }
        content: string
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (sessionId) {
          useChatStore.getState().appendToolResult(sessionId, data)
        }
      },
    )

    s.on(
      "llm:response:done",
      (data: {
        role: string
        content?: string | null
        reasoning?: string | null
        loop_name?: string
        session_id?: string
        tool_calls?: { id: string; function: { name: string; arguments: string } }[]
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (sessionId) {
          useChatStore.getState().finalizeAssistantMessage(sessionId, data)
        }
      },
    )

    s.on("chat:end", (data?: { status?: string; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        const status = data?.status ?? "completed"
        if (status === "interrupted") {
          useChatStore.getState().markInterrupted(sessionId)
        } else if (status === "failed") {
          useChatStore.getState().markFailed(sessionId)
        }
        useChatStore.getState().setStreaming(sessionId, false)
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "chat:end",
          title:
            status === "interrupted"
              ? "Run interrupted"
              : status === "failed"
                ? "Run failed"
                : "Run completed",
          status: status === "interrupted" || status === "failed" ? "error" : "done",
          detail:
            status === "interrupted"
              ? "Stopped by user"
              : status === "failed"
                ? "Streaming failed"
                : "Streaming finished",
        })
      }
    })

    s.on("task:updated", (data: { tasks: unknown[]; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useTaskStore.getState().setTasks(sessionId, data.tasks as never[])
      }
    })

    s.on("session:status", (data: { session_id: string; status: string; intent?: string }) => {
      useSessionStore.getState().updateSessionStatus(data.session_id, data.status as never)
      if (data.intent) {
        useSessionStore.getState().updateSessionIntent(data.session_id, data.intent)
      }
    })

    s.on("system:error", (data: { message: string; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useChatStore.getState().markFailed(sessionId)
        useChatStore.getState().addErrorMessage(sessionId, data.message)
        useChatStore.getState().setStreaming(sessionId, false)
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "system:error",
          title: "Runtime error",
          status: "error",
          detail: data.message,
        })
      }
    })

    s.on(
      "agent:start",
      (data: {
        skill_id?: string
        prompt?: string
        description?: string
        tool_call_id?: string
        loop_name?: string
        session_id?: string
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        const label = data.description || data.skill_id || "agent"
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "agent:start",
          title: `Agent: ${label}`,
          status: "running",
          detail: data.prompt,
          loopName: data.loop_name ?? label,
        })
        if (data.loop_name && data.tool_call_id) {
          useChatStore.getState().registerAgentLoop(sessionId, data.loop_name, {
            toolCallId: data.tool_call_id,
            description: data.description ?? label,
            status: "running",
          })
        }
      },
    )

    s.on(
      "agent:end",
      (data: {
        skill_id?: string
        description?: string
        ok: boolean
        error?: string
        loop_name?: string
        session_id?: string
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        const label = data.description || data.skill_id || "agent"
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "agent:end",
          title: `Agent: ${label}`,
          status: data.ok ? "done" : "error",
          detail: data.error,
          loopName: data.loop_name ?? label,
        })
        if (data.loop_name) {
          useChatStore
            .getState()
            .updateAgentLoopStatus(sessionId, data.loop_name, data.ok ? "done" : "error")
        }
      },
    )

    s.on("loop:turn", (data: { loop_name?: string; turn: number; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      useRuntimeStore.getState().addEvent(sessionId, {
        type: "loop:turn",
        title: `Turn ${data.turn}`,
        status: "info",
        detail: data.loop_name ?? "root",
        loopName: data.loop_name,
      })
    })

    s.on("system:compaction:start", (data: { estimated_tokens: number; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      useRuntimeStore.getState().addEvent(sessionId, {
        type: "system:compaction:start",
        title: "Context compaction",
        status: "running",
        detail: `~${data.estimated_tokens} tokens`,
      })
    })

    s.on(
      "system:compaction:end",
      (data: { before_tokens: number; after_tokens: number; session_id?: string }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "system:compaction:end",
          title: "Context compacted",
          status: "done",
          detail: `${data.before_tokens} -> ${data.after_tokens}`,
        })
      },
    )

    s.on(
      "bg:started",
      (data: { task_id: string; command: string; description?: string; session_id?: string }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        useBackgroundStore.getState().upsertTask(sessionId, {
        id: data.task_id,
        command: data.command,
        description: data.description,
        status: "running",
        elapsed_seconds: 0,
      })
        useRuntimeStore.getState().addEvent(sessionId, {
        type: "bg:started",
        title: data.description || `Background: ${data.task_id}`,
        status: "running",
        detail: data.command,
      })
      },
    )

    s.on("bg:tasks_completed", (data: { task_ids: string[]; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      useRuntimeStore.getState().addEvent(sessionId, {
        type: "bg:tasks_completed",
        title: "Background tasks completed",
        status: "done",
        detail: data.task_ids.join(", "),
      })
    })

    s.on("planning:enter", (data: { session_id: string }) => {
      useSessionStore.getState().setMode(data.session_id, "planning")
      useChatStore.getState().addPlanningMarker(data.session_id, "planning_enter")
    })

    s.on("planning:exit", (data: { session_id: string }) => {
      useSessionStore.getState().setMode(data.session_id, "executing")
      useChatStore.getState().addPlanningMarker(data.session_id, "planning_exit")
    })

    s.on(
      "plan:status:update",
      (data: {
        _statuses: Record<string, string>
        plan_yaml: string
        session_id: string
      }) => {
        this._pendingPlanYaml.set(data.session_id, data.plan_yaml)

        // Also apply immediately if messages already exist (runtime updates)
        const messages = useChatStore.getState().messages[data.session_id]
        if (!messages?.length) return

        const nextMessages = this._patchPlanWriteArguments(messages, data.plan_yaml)
        if (!nextMessages) return

        useChatStore.getState().setMessages(data.session_id, nextMessages)
      },
    )
    s.on("workspace:changed", () => {
      if (!this.subscribedSession) return
      const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
      if (!queryClient) return
      void queryClient.invalidateQueries({ queryKey: ["file-tree", this.subscribedSession] })
    })

    s.on("task:synced", (data: { tasks: unknown[]; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useTaskStore.getState().setTasks(sessionId, data.tasks as never[])
      }
    })

    s.on("session:rewind", (data: { checkpoint_id: string }) => {
      if (!this.subscribedSession) return
      const sessionId = this.subscribedSession
      // Clear mode so history reload can re-infer it
      const { modes, ...rest } = useSessionStore.getState()
      const { [sessionId]: _, ...restModes } = modes
      useSessionStore.setState({ ...rest, modes: restModes })
      // Re-load session state
      useSessionStore.getState().setActiveSession(sessionId)
      useRuntimeStore.getState().addEvent(sessionId, {
        type: "session:rewind",
        title: "Conversation rewound",
        status: "info",
        detail: data.checkpoint_id,
      })
      invalidateSessionCheckpoints(sessionId)
    })

    const handleArtifact = (data: {
      file_path: string
      content_type: string
      title: string
      content: string
      old_string?: string
      new_string?: string
    }) => {
      if (!this.subscribedSession) return
      const typeMap: Record<string, PreviewTarget["type"]> = {
        file: "file",
        markdown: "markdown",
        html: "html",
        image: "image",
        pdf: "pdf",
        docx: "docx",
      }
      const type = typeMap[data.content_type] ?? "file"
      // For binary types (image/pdf/docx), construct authed API URL
      let content = data.content
      if (type === "image" || type === "pdf" || type === "docx") {
        const sessionId = this.subscribedSession
        const encodedPath = encodeURIComponent(data.file_path)
        content = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodedPath}`)
      }
      const target: PreviewTarget = { type, content, title: data.title, key: data.file_path }
      useUiStore.getState().pushArtifact(target)
    }

    s.on("artifact:created", handleArtifact)
    s.on("artifact:updated", (data) => {
      if (!this.subscribedSession) return
      if (data.old_string != null && data.new_string != null) {
        // For edits, push a diff view
        useUiStore.getState().pushArtifact({
          type: "diff",
          content: data.new_string,
          oldContent: data.old_string,
          title: data.title,
          key: data.file_path,
        })
      } else {
        handleArtifact(data)
      }
    })
  }

  private _patchPlanWriteArguments(
    messages: ReturnType<typeof useChatStore.getState>["messages"][string],
    planYaml: string,
  ): ReturnType<typeof useChatStore.getState>["messages"][string] | null {
    for (let msgIndex = messages.length - 1; msgIndex >= 0; msgIndex -= 1) {
      const message = messages[msgIndex]
      if (message.role !== "assistant" || !message.tool_calls?.length) {
        continue
      }

      const nextToolCalls = [...message.tool_calls]
      for (let toolIdx = 0; toolIdx < nextToolCalls.length; toolIdx += 1) {
        const tc = nextToolCalls[toolIdx]
        if (tc.name !== "Write") {
          continue
        }
        if (tc.status && tc.status !== "done") continue
        if (typeof tc.result === "string" && tc.result.startsWith("错误")) continue

        try {
          const args = JSON.parse(tc.arguments)
          if (
            typeof args !== "object" ||
            args == null ||
            typeof args.file_path !== "string" ||
            (args.file_path !== "PLAN.yaml" && !args.file_path.endsWith("/PLAN.yaml"))
          ) {
            continue
          }

          const patch = { ...args, content: planYaml }
          if (patch.content === args.content) {
            return null
          }
          nextToolCalls[toolIdx] = { ...tc, arguments: JSON.stringify(patch) }
          const nextMessages = [...messages]
          nextMessages[msgIndex] = { ...message, tool_calls: nextToolCalls }
          return nextMessages
        } catch {
          /* JSON parse failed, skip this tool call */
        }
      }
    }

    return null
  }

  subscribe(sessionId: string) {
    this._pendingPlanYaml.delete(sessionId)
    if (this.subscribedSession) {
      this.socket.emit("session:unsubscribe", { session_id: this.subscribedSession })
    }
    this.subscribedSession = sessionId
    // Clear artifacts and card states from previous session
    useUiStore.getState().clearArtifacts()
    useCardStateStore.getState().clearAllStates()
    this.socket.emit("session:subscribe", { session_id: sessionId })
  }

  applyPendingPlanYaml(sessionId: string) {
    const planYaml = this._pendingPlanYaml.get(sessionId)
    this._pendingPlanYaml.delete(sessionId)
    if (!planYaml) return

    const messages = useChatStore.getState().messages[sessionId]
    const nextMessages = messages ? this._patchPlanWriteArguments(messages, planYaml) : null
    if (!nextMessages) {
      return
    }

    useChatStore.getState().setMessages(sessionId, nextMessages)
  }

  unsubscribe() {
    if (this.subscribedSession) {
      this.socket.emit("session:unsubscribe", { session_id: this.subscribedSession })
      this.subscribedSession = null
    }
  }

  send(
    sessionId: string,
    message: MessageContent,
    mode?: string,
    askuserAnswer?: Record<string, unknown>,
  ) {
    useChatStore.getState().addUserMessage(sessionId, message)
    useChatStore.getState().setStreaming(sessionId, true)
    // Optimistically update askAnswers so live multi-turn AskUserQuestion
    // sessions keep previously answered cards in answered state.
    if (askuserAnswer && typeof askuserAnswer.tool_call_id === "string") {
      const { tool_call_id, ...rest } = askuserAnswer
      const current = useChatStore.getState().askAnswers[sessionId] ?? {}
      useChatStore.getState().setAskAnswers(sessionId, {
        ...current,
        [tool_call_id]: rest as { selections: Record<number, number[]>; custom: Record<number, string> },
      })
    }
    useRuntimeStore.getState().addEvent(sessionId, {
      type: "chat:start",
      title: "User prompt sent",
      status: "running",
      detail: contentPreview(message),
    })
    this.socket.emit("chat:send", {
      session_id: sessionId,
      message,
      mode,
      askuser_answer: askuserAnswer,
    })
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

  destroy() {
    this.socket.removeAllListeners()
    this.socket.disconnect()
  }

  getSubscribedSession() {
    return this.subscribedSession
  }

}

export let agentSocket: AgentSocket | null = null

export function initSocket(backendUrl: string) {
  agentSocket?.destroy()
  agentSocket = new AgentSocket(backendUrl)
  return agentSocket
}

export function setSocketBaseUrl(backendUrl: string) {
  // Don't re-subscribe the old session — it likely doesn't exist on the new backend.
  // The UI layer will re-subscribe after fetching sessions from the new backend.
  return initSocket(backendUrl)
}

export function getSocket(): AgentSocket {
  if (!agentSocket) throw new Error("Socket not initialized. Call initSocket() first.")
  return agentSocket
}
