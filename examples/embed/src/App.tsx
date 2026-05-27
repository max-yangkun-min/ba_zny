import type { BladeClient } from "@blade-hq/agent-kit/client"
import { ChatView } from "@blade-hq/agent-kit/chat"
import {
  getSocket,
  useConnectionStore,
  useGisStore,
  useSessionStore,
  useUiBridgeStore,
} from "@blade-hq/agent-kit/react"
import { Bot, Eraser, KeyRound, Maximize2, Minimize2, PlugZap, RotateCcw, ScanLine } from "lucide-react"
import L, { type LatLngBounds, type Map as LeafletMap, type Marker } from "leaflet"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { CITIES, type City } from "./cities"
import { DEMO_SKILL_MD, DEMO_SKILL_NAME, DEMO_SKILL_TOOLS_PY } from "./demoSkill"

const SESSION_KEY = "blade-sdk-embed-session-id"
const EMPTY_MAP_COMMANDS: ReturnType<ReturnType<typeof useGisStore.getState>["getPendingMapCommands"]> = []

interface AppProps {
  client: BladeClient
  tokenStorageKey: string
}

export function App({ client, tokenStorageKey }: AppProps) {
  const [sessionId, setSessionId] = useState(() => getInitialSessionId())
  const [token, setToken] = useState(() => localStorage.getItem(tokenStorageKey)?.trim() ?? "")
  const [tokenDraft, setTokenDraft] = useState(token)
  const [showTokenForm, setShowTokenForm] = useState(!token)
  const [dockOpen, setDockOpen] = useState(true)
  const [selecting, setSelecting] = useState(false)
  const [mapReady, setMapReady] = useState(false)
  const [pickedIds, setPickedIds] = useState<Set<string>>(() => new Set())
  const [highlightedIds, setHighlightedIds] = useState<Set<string>>(() => new Set())
  const [pendingContextLabel, setPendingContextLabel] = useState("")
  const [status, setStatus] = useState("先加载地图操控技能，然后框选城市并让右侧助手高亮这些城市。")
  const [logs, setLogs] = useState<LogItem[]>([])

  const mapRef = useRef<LeafletMap | null>(null)
  const mapElRef = useRef<HTMLDivElement | null>(null)
  const markersRef = useRef<Map<string, Marker>>(new Map())
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const selectStartRef = useRef<{ x: number; y: number } | null>(null)

  const appendLog = useCallback((title: string, payload: unknown) => {
    setLogs((items) => [{ id: crypto.randomUUID(), time: new Date(), title, payload }, ...items].slice(0, 40))
  }, [])

  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)

  useEffect(() => {
    appendLog("socket status", { status: connectionStatus, reconnectAttempt })
  }, [appendLog, connectionStatus, reconnectAttempt])

  useEffect(() => {
    const socket = client.socket()
    const onConnect = () => appendLog("socket connected", { id: socket.id })
    const onConnectError = (error: Error) => appendLog("socket connect_error", { message: error.message })
    const onDisconnect = (reason: string) => appendLog("socket disconnected", { reason })

    socket.on("connect", onConnect)
    socket.on("connect_error", onConnectError)
    socket.on("disconnect", onDisconnect)
    return () => {
      socket.off("connect", onConnect)
      socket.off("connect_error", onConnectError)
      socket.off("disconnect", onDisconnect)
    }
  }, [appendLog, client])

  const ensureSession = useCallback(async () => {
    if (!token.trim()) {
      setShowTokenForm(true)
      throw new Error("请先填写 Blade Agent Token")
    }
    if (sessionId) return sessionId
    const created = await client.sessions.createSession("浙江城市调研")
    persistSessionId(created.session_id)
    setSessionId(created.session_id)
    return created.session_id
  }, [client, sessionId, token])

  const queueSelectedCities = useCallback(
    async (selected: City[]) => {
      const sid = await ensureSession()
      const names = selected.map((city) => city.name).join("、")
      const cityIds = selected.map((city) => city.id)
      const label = `地图选区 · ${selected.length} 座城市`

      useSessionStore.getState().setActiveSession(sid)
      useUiBridgeStore.getState().addPendingContext(sid, {
        label,
        content: cityIds.join(", "),
      })
      useUiBridgeStore.getState().addDraftAppend(sid, "请高亮这些城市。")

      setPendingContextLabel(label)
      setDockOpen(true)
      setStatus(`已选中 ${selected.length} 个城市：${names}。已写入右侧助手输入框。`)
      appendLog("map selection → chat input", { sessionId: sid, cityIds })
    },
    [appendLog, ensureSession],
  )

  useEffect(() => {
    if (!sessionId) return
    useSessionStore.getState().setActiveSession(sessionId)
    client.sessions.getSession(sessionId).then(
      (session) => {
        useSessionStore.setState((state) => ({
          sessions: upsertById(state.sessions, session),
        }))
      },
      () => undefined,
    )
  }, [client, sessionId])

  useEffect(() => {
    const mapEl = mapElRef.current
    if (!mapEl || mapRef.current) return

    const map = L.map(mapEl, { zoomControl: true }).setView([29.4, 120.4], 8)
    L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
      subdomains: "abcd",
      maxZoom: 19,
      attribution: "© OpenStreetMap contributors © CARTO",
    }).addTo(map)
    mapRef.current = map
    setMapReady(true)

    return () => {
      map.remove()
      mapRef.current = null
      markersRef.current.clear()
      setMapReady(false)
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return
    for (const city of CITIES) {
      const icon = buildCityIcon(city, pickedIds.has(city.id), highlightedIds.has(city.id))
      const marker = markersRef.current.get(city.id)
      if (marker) {
        marker.setIcon(icon)
      } else {
        markersRef.current.set(city.id, L.marker([city.lat, city.lng], { icon }).addTo(map))
      }
    }
  }, [pickedIds, highlightedIds, mapReady])

  useEffect(() => {
    const map = mapRef.current
    const mapEl = mapElRef.current
    if (!map || !mapEl) return

    mapEl.style.cursor = selecting ? "crosshair" : ""
    if (selecting) {
      map.dragging.disable()
      map.boxZoom.disable()
    } else {
      map.dragging.enable()
      map.boxZoom.enable()
    }

    function onMouseDown(event: MouseEvent) {
      if (!selecting || event.button !== 0 || !mapEl) return
      event.preventDefault()
      const rect = mapEl.getBoundingClientRect()
      selectStartRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const overlay = document.createElement("div")
      overlay.className = "select-overlay"
      overlay.style.left = `${selectStartRef.current.x}px`
      overlay.style.top = `${selectStartRef.current.y}px`
      overlay.style.width = "0px"
      overlay.style.height = "0px"
      mapEl.appendChild(overlay)
      overlayRef.current = overlay
    }

    function onMouseMove(event: MouseEvent) {
      const start = selectStartRef.current
      const overlay = overlayRef.current
      if (!selecting || !start || !overlay || !mapEl) return
      const rect = mapEl.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      overlay.style.left = `${Math.min(x, start.x)}px`
      overlay.style.top = `${Math.min(y, start.y)}px`
      overlay.style.width = `${Math.abs(x - start.x)}px`
      overlay.style.height = `${Math.abs(y - start.y)}px`
    }

    function onMouseUp(event: MouseEvent) {
      const start = selectStartRef.current
      const overlay = overlayRef.current
      if (!selecting || !start || !overlay || !map || !mapEl) return
      const rect = mapEl.getBoundingClientRect()
      const endX = event.clientX - rect.left
      const endY = event.clientY - rect.top
      const bounds = boundsFromPixels(map, Math.min(endX, start.x), Math.max(endX, start.x), Math.min(endY, start.y), Math.max(endY, start.y))
      overlay.remove()
      overlayRef.current = null
      selectStartRef.current = null
      setSelecting(false)

      const selected = CITIES.filter((city) => bounds.contains([city.lat, city.lng]))
      setPickedIds(new Set(selected.map((city) => city.id)))
      if (selected.length === 0) {
        setStatus("框选范围内没有城市。")
        return
      }
      void queueSelectedCities(selected).catch((error) => {
        appendLog("map selection failed", toErrorPayload(error))
        toast.error(error instanceof Error ? error.message : "写入地图选区失败")
      })
    }

    mapEl.addEventListener("mousedown", onMouseDown)
    mapEl.addEventListener("mousemove", onMouseMove)
    mapEl.addEventListener("mouseup", onMouseUp)
    return () => {
      mapEl.removeEventListener("mousedown", onMouseDown)
      mapEl.removeEventListener("mousemove", onMouseMove)
      mapEl.removeEventListener("mouseup", onMouseUp)
    }
  }, [appendLog, queueSelectedCities, selecting])

  const pendingMapCommands = useGisStore((state) =>
    sessionId ? state.pendingMapCommandsBySession[sessionId] ?? EMPTY_MAP_COMMANDS : EMPTY_MAP_COMMANDS,
  )

  useEffect(() => {
    if (!sessionId) return
    for (const command of pendingMapCommands) {
      if (command.action === "map.highlight") {
        const ids = readCityIds(command.payload)
        setHighlightedIds(new Set(ids))
        const names = CITIES.filter((city) => ids.includes(city.id)).map((city) => city.name).join("、")
        setStatus(`智能体已在地图上高亮 ${names || "(空)"}。`)
        appendLog("agent → map", { action: command.action, payload: command.payload })
      }
      useGisStore.getState().consumeMapCommand(sessionId, command.id)
    }
  }, [appendLog, pendingMapCommands, sessionId])

  const uploadSessionSkill = useCallback(async () => {
    try {
      const sid = await ensureSession()
      const result = await client.skills.uploadSessionSkill(sid, {
        name: DEMO_SKILL_NAME,
        files: [
          { path: "SKILL.md", content: DEMO_SKILL_MD },
          { path: "tools.py", content: DEMO_SKILL_TOOLS_PY },
        ],
      })
      const skills = await client.skills.listSessionSkills(sid)
      appendLog("upload session skill", result)
      appendLog("session skills", { count: skills.length, names: skills.map((skill) => skill.display_name || skill.skill_id) })
      toast.success("地图操控技能已加载")
      setStatus(`已向当前 session 上传技能 ${DEMO_SKILL_NAME}。现在可以框选城市并让助手高亮。`)
    } catch (error) {
      appendLog("upload session skill failed", toErrorPayload(error))
      toast.error(error instanceof Error ? error.message : "技能加载失败")
    }
  }, [appendLog, client, ensureSession])

  const saveToken = useCallback(() => {
    const nextToken = tokenDraft.trim()
    if (!nextToken) {
      localStorage.removeItem(tokenStorageKey)
      setToken("")
      setShowTokenForm(true)
      client.socket().disconnect()
      toast.message("Token 已清空")
      return
    }

    localStorage.setItem(tokenStorageKey, nextToken)
    setToken(nextToken)
    setShowTokenForm(false)
    getSocket().reconnect()
    toast.success("Token 已保存")
  }, [client, tokenDraft, tokenStorageKey])

  const editToken = useCallback(() => {
    setTokenDraft(localStorage.getItem(tokenStorageKey)?.trim() ?? "")
    setShowTokenForm(true)
  }, [tokenStorageKey])

  const clearSelection = useCallback(() => {
    setPickedIds(new Set())
    setHighlightedIds(new Set())
    setPendingContextLabel("")
    setStatus("已清除所有选择和高亮。")
  }, [])

  const resetSession = useCallback(() => {
    localStorage.removeItem(SESSION_KEY)
    setSessionId("")
    setPendingContextLabel("")
    setStatus("已清空 session，下一次发送或上传技能会创建新会话。")
  }, [])

  const chatNode = useMemo(() => {
    if (!token) {
      return <TokenPrompt tokenDraft={tokenDraft} onTokenChange={setTokenDraft} onSave={saveToken} />
    }
    if (!sessionId) {
      return (
        <div className="empty-chat">
          <Bot size={28} />
          <button type="button" onClick={() => void ensureSession()}>
            开始会话
          </button>
        </div>
      )
    }
    return (
      <ChatView
        sessionId={sessionId}
        onResyncSkills={() => client.skills.resyncSkills(sessionId)}
        classNames={{
          root: "demo-chat-root",
          messageListContent: "demo-message-list",
          chatInputRoot: "demo-chat-input",
        }}
      />
    )
  }, [client, ensureSession, saveToken, sessionId, token, tokenDraft])

  return (
    <main className="app-shell">
      <div ref={mapElRef} className="map-canvas" />

      <section className="toolbar">
        <h1>浙江城市调研</h1>
        <button type="button" onClick={() => void uploadSessionSkill()}>
          <PlugZap size={15} />
          加载地图操控技能
        </button>
        <button type="button" onClick={() => setSelecting((value) => !value)}>
          <ScanLine size={15} />
          {selecting ? "取消框选" : "开始框选城市"}
        </button>
        <button type="button" className="secondary" onClick={clearSelection}>
          <Eraser size={15} />
          清除选择
        </button>
        <span className="session-badge">{sessionId ? `session: ${sessionId}` : "session: 未建立"}</span>
        <button type="button" className="secondary icon-only" title="重置会话" onClick={resetSession}>
          <RotateCcw size={15} />
        </button>
        <button type="button" className="secondary" onClick={editToken}>
          <KeyRound size={15} />
          {token ? "修改 Token" : "填写 Token"}
        </button>
      </section>

      <section className="status-panel">{status}</section>

      <section className="log-panel">
        <div className="log-header">
          <span>集成日志</span>
          <button type="button" onClick={() => setLogs([])}>
            清空
          </button>
        </div>
        <div className="log-lines">
          {logs.map((item) => (
            <pre key={item.id}>{`[${item.time.toLocaleTimeString()}] ${item.title}\n${JSON.stringify(item.payload, null, 2)}`}</pre>
          ))}
        </div>
      </section>

      <aside className={dockOpen ? "agent-panel open" : "agent-panel"}>
        <button type="button" className="dock-pill" onClick={() => setDockOpen(true)}>
          <Bot size={17} />
          和 Blade 助手对话
        </button>
        <div className="dock-window">
          <header>
            <div>
              <strong>Blade 助手</strong>
              {pendingContextLabel && <span>{pendingContextLabel}</span>}
            </div>
            <button type="button" className="icon-only" onClick={() => setDockOpen(false)}>
              {dockOpen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          </header>
          {chatNode}
        </div>
      </aside>

      {showTokenForm && token && (
        <TokenDialog
          tokenDraft={tokenDraft}
          onTokenChange={setTokenDraft}
          onSave={saveToken}
          onClose={() => setShowTokenForm(false)}
        />
      )}
    </main>
  )
}

interface LogItem {
  id: string
  time: Date
  title: string
  payload: unknown
}

function getInitialSessionId() {
  const params = new URLSearchParams(window.location.search)
  const fromUrl = params.get("session_id")
  if (fromUrl) {
    localStorage.setItem(SESSION_KEY, fromUrl)
    return fromUrl
  }
  return localStorage.getItem(SESSION_KEY) ?? ""
}

function persistSessionId(sessionId: string) {
  localStorage.setItem(SESSION_KEY, sessionId)
  const url = new URL(window.location.href)
  url.searchParams.set("session_id", sessionId)
  window.history.replaceState({}, "", url.toString())
}

function upsertById<T extends { id: string }>(items: T[], item: T) {
  return items.some((existing) => existing.id === item.id)
    ? items.map((existing) => (existing.id === item.id ? item : existing))
    : [item, ...items]
}

function buildCityIcon(city: City, picked: boolean, highlighted: boolean) {
  const className = ["city-marker", picked ? "picked" : "", highlighted ? "highlighted" : ""]
    .filter(Boolean)
    .join(" ")
  return L.divIcon({
    className: "",
    html: `<div class="${className}"></div><div class="city-label">${city.name}</div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  })
}

function boundsFromPixels(map: LeafletMap, left: number, right: number, top: number, bottom: number): LatLngBounds {
  return L.latLngBounds(map.containerPointToLatLng([left, bottom]), map.containerPointToLatLng([right, top]))
}

function readCityIds(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("cityIds" in payload)) return []
  const cityIds = (payload as { cityIds?: unknown }).cityIds
  return Array.isArray(cityIds) ? cityIds.filter((id): id is string => typeof id === "string") : []
}

function toErrorPayload(error: unknown) {
  return error instanceof Error ? { name: error.name, message: error.message } : { error }
}

interface TokenFormProps {
  tokenDraft: string
  onTokenChange: (token: string) => void
  onSave: () => void
}

function TokenPrompt({ tokenDraft, onTokenChange, onSave }: TokenFormProps) {
  return (
    <div className="empty-chat">
      <KeyRound size={28} />
      <p>填写 Blade Agent Token 后开始测试 SDK 嵌入能力。</p>
      <TokenInput tokenDraft={tokenDraft} onTokenChange={onTokenChange} onSave={onSave} />
    </div>
  )
}

function TokenDialog({
  tokenDraft,
  onTokenChange,
  onSave,
  onClose,
}: TokenFormProps & { onClose: () => void }) {
  return (
    <div className="token-backdrop" role="presentation">
      <section className="token-dialog" aria-label="Token 设置">
        <header>
          <strong>Blade Agent Token</strong>
          <button type="button" className="secondary icon-only" onClick={onClose}>
            ×
          </button>
        </header>
        <p>Token 会保存在当前浏览器的 localStorage 中，可随时修改或清空。</p>
        <TokenInput tokenDraft={tokenDraft} onTokenChange={onTokenChange} onSave={onSave} />
      </section>
    </div>
  )
}

function TokenInput({ tokenDraft, onTokenChange, onSave }: TokenFormProps) {
  return (
    <form
      className="token-form"
      onSubmit={(event) => {
        event.preventDefault()
        onSave()
      }}
    >
      <input
        type="password"
        value={tokenDraft}
        placeholder="输入 Blade Agent Token"
        autoComplete="off"
        onChange={(event) => onTokenChange(event.currentTarget.value)}
      />
      <button type="submit">保存</button>
    </form>
  )
}
