import { apiFetch, getAuthedUrl } from "@/agent"
import { FitAddon } from "@xterm/addon-fit"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { Plus, Terminal as TerminalIcon, X } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useParams, useSearch } from "wouter"

interface CliSessionCreateResponse {
  session_id: string
  url: string
  runtime_id: string
  command?: string | null
}

interface CliSessionSummary {
  session_id: string
  runtime_id: string
  command?: string | null
  started_at?: number | null
  done: boolean
  exit_code?: number | null
}

interface CliSessionListResponse {
  sessions: CliSessionSummary[]
  default_runtime_id?: string
}

interface DaemonInstanceSummary {
  id: string
  os?: string | null
}

interface DaemonInstanceListResponse {
  instances: DaemonInstanceSummary[]
}

interface CliTab {
  runtimeId: string
  sessionId: string
  title: string
  command?: string | null
}

export function AgentCliPage() {
  const { daemonId = "", runtimeId = "" } = useParams<{ daemonId: string; runtimeId?: string }>()
  const search = useSearch()
  const decodedDaemonId = safeDecode(daemonId)
  const searchParams = new URLSearchParams(search)
  const requestedRuntimeId = runtimeId ? safeDecode(runtimeId) : (searchParams.get("runtime_id") || "")
  const requestedSessionId = searchParams.get("session_id") || ""
  const [tabs, setTabs] = useState<CliTab[]>([])
  const [activeSessionId, setActiveSessionId] = useState("")
  const [statusBySession, setStatusBySession] = useState<Record<string, string>>({})
  const [creatingRuntimeId, setCreatingRuntimeId] = useState<string | null>(null)
  const [loadedExistingSessions, setLoadedExistingSessions] = useState(false)
  const [defaultShellRuntime, setDefaultShellRuntime] = useState<string | null>(null)
  const handledRequestRef = useRef("")
  const tabsRef = useRef<CliTab[]>([])
  const creatingRuntimeIdsRef = useRef(new Set<string>())

  useEffect(() => {
    let active = true

    async function loadDaemonSystem() {
      try {
        const data = await apiFetch<DaemonInstanceListResponse>("/api/daemon/instances")
        if (!active) return
        const daemon = data.instances.find((instance) => instance.id === decodedDaemonId)
        if (daemon) {
          setDefaultShellRuntime(isWindowsDaemon(daemon.os) ? "powershell" : "bash")
        }
      } catch {
        // The terminal-session request below may still provide the daemon OS.
      }
    }

    void loadDaemonSystem()
    return () => {
      active = false
    }
  }, [decodedDaemonId])

  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  const stopSession = useCallback(async (sessionId: string) => {
    try {
      await apiFetch(`/api/daemon/instances/${encodeURIComponent(decodedDaemonId)}/cli-sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      })
    } catch {
      // 关闭路径尽力而为；daemon 侧还需要 TTL 兜底。
    }
  }, [decodedDaemonId])

  const activateSession = useCallback((sessionId: string) => {
    setActiveSessionId(sessionId)
    const tab = tabsRef.current.find((item) => item.sessionId === sessionId)
    const query = new URLSearchParams()
    if (tab?.runtimeId) query.set("runtime_id", tab.runtimeId)
    query.set("session_id", sessionId)
    window.history.replaceState(null, "", `/agent-cli/${encodeURIComponent(decodedDaemonId)}?${query.toString()}`)
  }, [decodedDaemonId])

  const openRuntime = useCallback(async (targetRuntimeId: string, options?: { newWindow?: boolean }) => {
    const runtime = targetRuntimeId.trim()
    if (!runtime) return
    const existing = options?.newWindow ? undefined : tabsRef.current.find((tab) => tab.runtimeId === runtime)
    if (existing) {
      activateSession(existing.sessionId)
      return
    }
    if (creatingRuntimeIdsRef.current.has(runtime)) {
      return
    }
    creatingRuntimeIdsRef.current.add(runtime)
    setCreatingRuntimeId(runtime)
    try {
      const session = await apiFetch<CliSessionCreateResponse>(
        `/api/daemon/instances/${encodeURIComponent(decodedDaemonId)}/cli-sessions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runtime_id: runtime }),
        },
      )
      const tab: CliTab = {
        runtimeId: session.runtime_id || runtime,
        sessionId: session.session_id,
        title: runtimeLabel(session.runtime_id || runtime),
        command: session.command,
      }
      setTabs((current) => current.some((item) => item.sessionId === tab.sessionId) ? current : [...current, tab])
      tabsRef.current = tabsRef.current.some((item) => item.sessionId === tab.sessionId) ? tabsRef.current : [...tabsRef.current, tab]
      activateSession(tab.sessionId)
      setStatusBySession((current) => ({ ...current, [tab.sessionId]: "正在连接终端" }))
    } catch (error) {
      setStatusBySession((current) => ({
        ...current,
        [`error:${runtime}`]: error instanceof Error ? error.message : "CLI 会话创建失败",
      }))
    } finally {
      creatingRuntimeIdsRef.current.delete(runtime)
      setCreatingRuntimeId(null)
    }
  }, [activateSession, decodedDaemonId])

  useEffect(() => {
    let active = true

    async function loadExistingSessions() {
      try {
        const data = await apiFetch<CliSessionListResponse>(
          `/api/daemon/instances/${encodeURIComponent(decodedDaemonId)}/cli-sessions`,
        )
        if (!active) return
        setDefaultShellRuntime(data.default_runtime_id || "bash")
        const restoredTabs = [...data.sessions]
          .sort((left, right) => (left.started_at ?? 0) - (right.started_at ?? 0))
          .map((session) => ({
          runtimeId: session.runtime_id,
          sessionId: session.session_id,
          title: runtimeLabel(session.runtime_id),
          command: session.command,
          }))
        tabsRef.current = restoredTabs
        setTabs(restoredTabs)
        setStatusBySession(Object.fromEntries(data.sessions.map((session) => [
          session.session_id,
          session.done
            ? `已退出${typeof session.exit_code === "number" ? ` (${session.exit_code})` : ""}`
            : "终端已连接",
        ])))
        if (restoredTabs.length) {
          const requestedTab = requestedSessionId
            ? restoredTabs.find((tab) => tab.sessionId === requestedSessionId)
            : requestedRuntimeId
              ? restoredTabs.find((tab) => tab.runtimeId === requestedRuntimeId)
              : null
          activateSession((requestedTab || restoredTabs[0]).sessionId)
        }
      } catch (error) {
        if (active) {
          setStatusBySession((current) => ({
            ...current,
            __list_error__: error instanceof Error ? error.message : "终端会话加载失败",
          }))
        }
      } finally {
        if (active) setLoadedExistingSessions(true)
      }
    }

    void loadExistingSessions()
    return () => {
      active = false
    }
  }, [activateSession, decodedDaemonId, requestedRuntimeId, requestedSessionId])

  useEffect(() => {
    if (!loadedExistingSessions || !requestedRuntimeId) return
    const requestKey = `${decodedDaemonId}:${requestedRuntimeId}:${search}`
    if (handledRequestRef.current === requestKey) return
    handledRequestRef.current = requestKey
    void openRuntime(requestedRuntimeId)
  }, [decodedDaemonId, loadedExistingSessions, openRuntime, requestedRuntimeId, search])

  useEffect(() => {
    function handleOpenRuntimeMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return
      const data = event.data as { type?: string; daemonId?: string; runtimeId?: string }
      if (data?.type !== "blade-agent-cli:open-runtime") return
      if (data.daemonId !== decodedDaemonId) return
      if (!data.runtimeId) return
      window.focus()
      void openRuntime(data.runtimeId)
    }

    window.addEventListener("message", handleOpenRuntimeMessage)
    return () => window.removeEventListener("message", handleOpenRuntimeMessage)
  }, [decodedDaemonId, openRuntime])

  const closeTab = useCallback((sessionId: string) => {
    const currentTabs = tabsRef.current
    const closingIndex = currentTabs.findIndex((tab) => tab.sessionId === sessionId)
    void stopSession(sessionId)
    setTabs((current) => current.filter((tab) => tab.sessionId !== sessionId))
    setStatusBySession((current) => {
      const next = { ...current }
      delete next[sessionId]
      return next
    })
    if (activeSessionId === sessionId) {
      const nextTab = currentTabs[closingIndex + 1] || currentTabs[closingIndex - 1]
      if (nextTab) {
        activateSession(nextTab.sessionId)
      } else {
        setActiveSessionId("")
        window.history.replaceState(null, "", `/agent-cli/${encodeURIComponent(decodedDaemonId)}`)
      }
    }
  }, [activateSession, activeSessionId, decodedDaemonId, stopSession])

  const activeTab = tabs.find((tab) => tab.sessionId === activeSessionId)
  const visibleStatus = activeTab
    ? statusBySession[activeTab.sessionId] || "终端已连接"
    : creatingRuntimeId
      ? `正在打开 ${runtimeLabel(creatingRuntimeId)}`
      : statusBySession.__list_error__ || "终端待连接"

  return (
    <div className="flex h-screen min-h-0 flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <main className="flex min-h-0 flex-1 overflow-hidden">
        <section
          className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-zinc-950"
        >
          <div className="flex h-10 min-w-0 shrink-0 items-center gap-1 border-b border-white/10 px-2 text-xs text-zinc-400">
            <div className="flex shrink-0 items-center gap-2 border-r border-white/10 pr-3 text-zinc-200">
              <TerminalIcon size={15} />
            </div>
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
              {tabs.length ? tabs.map((tab) => (
                <button
                  key={tab.sessionId}
                  type="button"
                  onClick={() => activateSession(tab.sessionId)}
                  className={`group flex h-7 shrink-0 items-center gap-2 rounded-md px-2 font-mono transition-colors ${
                    tab.sessionId === activeSessionId
                      ? "bg-black text-white ring-1 ring-inset ring-white/35 shadow-sm"
                      : tab.runtimeId === "bash"
                        ? "bg-zinc-900/70 text-zinc-300 hover:bg-zinc-800 hover:text-white"
                        : "text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                  }`}
                >
                  <span className="max-w-40 truncate">{tab.title}</span>
                  {/* biome-ignore lint/a11y/useSemanticElements: 关闭键嵌在标签页 <button> 内，再套一层原生 button 是非法嵌套 */}
                  <span
                    role="button"
                    tabIndex={0}
                    aria-label={`关闭 ${tab.title}`}
                    title="关闭"
                    onClick={(event) => {
                      event.stopPropagation()
                      closeTab(tab.sessionId)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault()
                        event.stopPropagation()
                        closeTab(tab.sessionId)
                      }
                    }}
                    className="inline-flex h-4 w-4 items-center justify-center rounded text-zinc-500 opacity-70 hover:bg-white/10 hover:text-zinc-100 group-hover:opacity-100"
                  >
                    <X size={12} />
                  </span>
                </button>
              )) : (
                <div className="px-2 font-mono text-zinc-500">从设置里的智能体行打开 CLI 会话</div>
              )}
              <button
                type="button"
                title={defaultShellRuntime ? `新建 ${runtimeLabel(defaultShellRuntime)} 窗口` : "正在读取电脑系统"}
                aria-label={defaultShellRuntime ? `新建 ${runtimeLabel(defaultShellRuntime)} 窗口` : "正在读取电脑系统"}
                onClick={() => {
                  if (defaultShellRuntime) void openRuntime(defaultShellRuntime, { newWindow: true })
                }}
                disabled={!defaultShellRuntime || creatingRuntimeId === defaultShellRuntime}
                className="ml-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50"
              >
                <Plus size={15} />
              </button>
            </div>
            <div className="ml-2 shrink-0 border-l border-white/10 pl-3 text-zinc-500">{visibleStatus}</div>
          </div>
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {tabs.map((tab) => (
              <TerminalTabView
                key={tab.sessionId}
                daemonId={decodedDaemonId}
                tab={tab}
                active={tab.sessionId === activeSessionId}
                onStatus={(status) => setStatusBySession((current) => ({ ...current, [tab.sessionId]: status }))}
              />
            ))}
            {!tabs.length ? (
              <div className="flex h-full items-center justify-center p-6 font-mono text-sm text-zinc-500">
                {creatingRuntimeId ? `正在打开 ${runtimeLabel(creatingRuntimeId)}...` : "没有打开的终端"}
              </div>
            ) : null}
          </div>
        </section>
      </main>
    </div>
  )
}

function TerminalTabView({
  daemonId,
  tab,
  active,
  onStatus,
}: {
  daemonId: string
  tab: CliTab
  active: boolean
  onStatus: (status: string) => void
}) {
  const terminalHostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const doneRef = useRef(false)
  const onStatusRef = useRef(onStatus)
  const streamRef = useRef<WebSocket | null>(null)
  const pendingInputRef = useRef<string[]>([])

  useEffect(() => {
    onStatusRef.current = onStatus
  }, [onStatus])

  useEffect(() => {
    const host = terminalHostRef.current
    if (!host) return

    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 14,
      fontWeight: 500,
      fontWeightBold: 700,
      rows: 30,
      cols: 100,
      scrollback: 5000,
      theme: {
        background: "#111827",
        foreground: "#eef2f7",
        cursor: "#93c5fd",
        cursorAccent: "#111827",
        selectionBackground: "#334155",
        selectionInactiveBackground: "#273449",
        black: "#111827",
        red: "#f87171",
        green: "#86efac",
        yellow: "#fde68a",
        blue: "#93c5fd",
        magenta: "#c4b5fd",
        cyan: "#67e8f9",
        white: "#eef2f7",
        brightBlack: "#64748b",
        brightRed: "#fca5a5",
        brightGreen: "#bbf7d0",
        brightYellow: "#fef3c7",
        brightBlue: "#bfdbfe",
        brightMagenta: "#ddd6fe",
        brightCyan: "#a5f3fc",
        brightWhite: "#ffffff",
      },
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(host)
    fitAddon.fit()
    terminalRef.current = terminal
    fitAddonRef.current = fitAddon
    onStatusRef.current("正在连接终端")

    const streamUrl = getAuthedUrl(
      `/api/daemon/instances/${encodeURIComponent(daemonId)}/cli-sessions/${encodeURIComponent(tab.sessionId)}/stream`,
    ).replace(/^http/, "ws")
    const stream = new WebSocket(streamUrl)
    streamRef.current = stream
    stream.onopen = () => {
      stream.send(JSON.stringify({ type: "resize", rows: terminal.rows, cols: terminal.cols }))
      for (const data of pendingInputRef.current) stream.send(JSON.stringify({ type: "input", data }))
      pendingInputRef.current = []
      onStatusRef.current("终端已连接")
    }
    // 后端先订阅再拉快照，这中间产生的输出会既走实时推送、又落在快照里。
    // 每条实时分片带的 offset 是它的结束位置，快照的 offset 是快照的结束位置，
    // 据此把已经被快照覆盖的分片丢掉；快照到达前先攒着，不能直接写进终端。
    let snapshotOffset: number | null = null
    let pendingChunks: { offset?: number; data: string | Uint8Array }[] = []
    const writeLiveChunk = (chunk: { offset?: number; data: string | Uint8Array }) => {
      if (snapshotOffset === null) {
        pendingChunks.push(chunk)
        return
      }
      if (typeof chunk.offset === "number" && chunk.offset <= snapshotOffset) return
      terminal.write(chunk.data)
    }
    stream.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          type?: string
          output?: string
          offset?: number
          data_base64?: string
          code?: number
          error?: string
        }
        if (message.type === "terminal_snapshot") {
          if (message.output) terminal.write(message.output)
          snapshotOffset = typeof message.offset === "number" ? message.offset : -1
          const buffered = pendingChunks
          pendingChunks = []
          for (const chunk of buffered) writeLiveChunk(chunk)
          if ((message as { done?: boolean }).done) {
            doneRef.current = true
            onStatusRef.current("终端已退出")
          }
        }
        if (message.type === "terminal_output" && message.data_base64) {
          writeLiveChunk({ offset: message.offset, data: decodeBase64(message.data_base64) })
        }
        if (message.type === "terminal_exit") {
          doneRef.current = true
          onStatusRef.current(`已退出${typeof message.code === "number" ? ` (${message.code})` : ""}`)
        }
        if (message.type === "terminal_error") onStatusRef.current(message.error || "终端连接失败")
      } catch {
        onStatusRef.current("终端消息解析失败")
      }
    }
    stream.onerror = () => onStatusRef.current("终端连接失败")
    stream.onclose = () => {
      if (!doneRef.current) onStatusRef.current("终端连接已断开")
    }
    const inputSubscription = terminal.onData((data) => {
      if (doneRef.current) return
      if (stream.readyState === WebSocket.OPEN) {
        stream.send(JSON.stringify({ type: "input", data }))
      } else {
        pendingInputRef.current.push(data)
      }
    })
    const resizeSubscription = terminal.onResize((size) => {
      if (stream.readyState === WebSocket.OPEN) {
        stream.send(JSON.stringify({ type: "resize", rows: size.rows, cols: size.cols }))
      }
    })
    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit()
    })
    resizeObserver.observe(host)

    return () => {
      resizeObserver.disconnect()
      inputSubscription.dispose()
      resizeSubscription.dispose()
      if (streamRef.current === stream) streamRef.current = null
      stream.close()
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [daemonId, tab.sessionId])

  useEffect(() => {
    if (active) {
      fitAddonRef.current?.fit()
      terminalRef.current?.focus()
    }
  }, [active])

  return (
    <div
      className={`absolute inset-0 min-h-0 w-full overflow-hidden bg-[#111827] p-2 ${active ? "block" : "hidden"} [&_.xterm]:h-full [&_.xterm]:w-full [&_.xterm]:bg-[#111827] [&_.xterm-screen]:h-full [&_.xterm-screen]:w-full [&_.xterm-viewport]:w-full [&_.xterm-viewport]:bg-[#111827]`}
      ref={terminalHostRef}
    />
  )
}

function runtimeLabel(runtimeId: string) {
  const value = runtimeId.trim()
  const provider = value.startsWith("rt_") ? value.slice(3) : value
  if (provider === "bash") return "Bash"
  if (provider === "powershell") return "PowerShell"
  if (provider === "codex") return "Codex"
  if (provider === "claude") return "Claude Code"
  if (provider === "opencode") return "OpenCode"
  if (provider === "pi") return "Pi"
  return value || "CLI"
}

function isWindowsDaemon(os: string | null | undefined) {
  return /^windows/i.test(os?.trim() || "")
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = window.atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}
