import { animate, motion, type PanInfo, useMotionValue } from "motion/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useShallow } from "zustand/react/shallow"
import { useBridgeDevtoolsStore } from "./store"
import { tapBridgeEvent } from "./tap"
import type {
  BridgeEventDirection,
  BridgeEventRecord,
  BridgeEventSide,
} from "./types"

const FAB_HEIGHT = 44
const FAB_PEEK = 18
const FAB_POS_STORAGE = "blade.bridge-devtools-fab.pos"
const FAB_SPRING = { type: "spring" as const, stiffness: 380, damping: 32 }

interface FabSavedPos {
  x: number
  y: number
}

function clamp(v: number, min: number, max: number) {
  return Math.min(Math.max(v, min), max)
}

function loadFabPos(): FabSavedPos | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(FAB_POS_STORAGE)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (typeof parsed?.x === "number" && typeof parsed?.y === "number") {
      return { x: parsed.x, y: parsed.y }
    }
  } catch {
    /* ignore */
  }
  return null
}

function saveFabPos(pos: FabSavedPos) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(FAB_POS_STORAGE, JSON.stringify(pos))
  } catch {
    /* ignore */
  }
}

function snapXToEdge(currentX: number, btnW: number) {
  const maxX = Math.max(0, window.innerWidth - btnW)
  const center = currentX + btnW / 2
  return center < window.innerWidth / 2 ? 0 : maxX
}

function hiddenXFor(snappedX: number, btnW: number) {
  const maxX = Math.max(0, window.innerWidth - btnW)
  const offset = Math.max(0, btnW - FAB_PEEK)
  return snappedX <= maxX / 2 ? snappedX - offset : snappedX + offset
}

function defaultFabPos(): FabSavedPos {
  if (typeof window === "undefined") return { x: 0, y: 0 }
  return {
    x: window.innerWidth,
    y: window.innerHeight - FAB_HEIGHT - 80,
  }
}

type SideTab = "agent" | "host" | string

const DIRECTION_LABEL: Record<BridgeEventDirection, string> = {
  "host-to-agent": "host → agent",
  "agent-to-host": "agent → host",
  "host-to-iframe": "host → iframe",
  "iframe-to-host": "iframe → host",
}

const ALL_DIRECTIONS: BridgeEventDirection[] = [
  "host-to-agent",
  "agent-to-host",
  "host-to-iframe",
  "iframe-to-host",
]

function safeStringify(value: unknown, indent?: number) {
  // 通过 postMessage 结构化克隆进来的 payload 可能带 BigInt、cyclic、
  // 或其它 JSON.stringify 处理不了的值，必须包一层 fallback，否则
  // 任何搜索/展开/导出都会把 devtools 自己炸掉。
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(
      value,
      (_k, v) => {
        if (typeof v === "bigint") return `${v.toString()}n`
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]"
          seen.add(v)
        }
        return v
      },
      indent,
    ) ?? String(value)
  } catch (err) {
    return `[unserializable: ${(err as Error).message}]`
  }
}

function formatTime(ts: number) {
  const d = new Date(ts)
  const pad = (n: number) => n.toString().padStart(2, "0")
  const ms = d.getMilliseconds().toString().padStart(3, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${ms}`
}

function filterEvents(
  events: BridgeEventRecord[],
  tab: SideTab,
  search: string,
  enabledDirections: Set<BridgeEventDirection>,
) {
  const needle = search.trim().toLowerCase()
  return events.filter((e) => {
    if (tab === "agent" && e.side !== "agent") return false
    if (tab !== "agent" && tab !== "host" && e.iframeKey !== tab) return false
    if (tab === "host" && e.side !== "host") return false
    if (!enabledDirections.has(e.direction)) return false
    if (needle) {
      const hay = `${e.action} ${safeStringify(e.payload ?? "")} ${e.note ?? ""}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })
}

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([safeStringify(data, 2)], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function BridgeDevtoolsFab() {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<SideTab>("agent")
  const [search, setSearch] = useState("")
  const [enabled, setEnabled] = useState<Set<BridgeEventDirection>>(
    () => new Set(ALL_DIRECTIONS),
  )
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const events = useBridgeDevtoolsStore((s) => s.events)
  const iframes = useBridgeDevtoolsStore(useShallow((s) => Object.values(s.iframes)))
  const clear = useBridgeDevtoolsStore((s) => s.clear)

  const filtered = useMemo(
    () => filterEvents(events, tab, search, enabled),
    [events, tab, search, enabled],
  )

  const counts = useMemo(() => {
    const c = { agent: 0, host: 0 as number }
    const perIframe: Record<string, number> = {}
    for (const e of events) {
      if (e.side === "agent") c.agent++
      else c.host++
      if (e.iframeKey) perIframe[e.iframeKey] = (perIframe[e.iframeKey] ?? 0) + 1
    }
    return { ...c, perIframe }
  }, [events])

  const rejectedCount = events.filter((e) => e.rejected).length

  const initialPos = useMemo(() => {
    const saved = loadFabPos() ?? defaultFabPos()
    if (typeof window === "undefined") return saved
    return {
      x: saved.x,
      y: clamp(saved.y, 0, Math.max(0, window.innerHeight - FAB_HEIGHT)),
    }
  }, [])
  const [snapped, setSnapped] = useState<FabSavedPos>(initialPos)
  const [btnW, setBtnW] = useState(FAB_HEIGHT)
  const [hover, setHover] = useState(false)
  const [dragging, setDragging] = useState(false)
  const x = useMotionValue(initialPos.x)
  const y = useMotionValue(initialPos.y)
  const btnRef = useRef<HTMLButtonElement | null>(null)

  // Measure rendered button width — needed for edge snapping math.
  useEffect(() => {
    const el = btnRef.current
    if (!el) return
    const update = () => setBtnW(el.offsetWidth || FAB_HEIGHT)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Drive the visible/hidden animation imperatively against the motion value.
  // Recompute edgeX each tick so width measurement / viewport resize stay correct.
  const visible = open || hover || dragging
  useEffect(() => {
    if (dragging) return
    const edgeX = snapXToEdge(snapped.x, btnW)
    const targetX = visible ? edgeX : hiddenXFor(edgeX, btnW)
    const ctrl = animate(x, targetX, FAB_SPRING)
    return () => ctrl.stop()
  }, [visible, snapped.x, btnW, dragging, x])

  // Re-snap to nearest edge on viewport resize.
  useEffect(() => {
    const onResize = () => {
      const newX = snapXToEdge(snapped.x, btnW)
      const newY = clamp(snapped.y, 0, window.innerHeight - FAB_HEIGHT)
      if (newX !== snapped.x || newY !== snapped.y) {
        setSnapped({ x: newX, y: newY })
        saveFabPos({ x: newX, y: newY })
        y.set(newY)
      }
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [snapped.x, snapped.y, btnW, y])

  const handleDragEnd = (_: PointerEvent | MouseEvent | TouchEvent, _info: PanInfo) => {
    const newX = snapXToEdge(x.get(), btnW)
    const newY = clamp(y.get(), 0, window.innerHeight - FAB_HEIGHT)
    setSnapped({ x: newX, y: newY })
    saveFabPos({ x: newX, y: newY })
    setDragging(false)
    animate(x, newX, FAB_SPRING)
    animate(y, newY, FAB_SPRING)
  }

  return (
    <>
      <motion.div
        style={{
          x,
          y,
          position: "fixed",
          top: 0,
          left: 0,
          zIndex: 9998,
          touchAction: "none",
        }}
        drag
        dragMomentum={false}
        dragElastic={0.05}
        onDragStart={() => setDragging(true)}
        onDragEnd={handleDragEnd}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
      >
        <button
          ref={btnRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex h-11 min-w-[44px] cursor-grab items-center justify-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))]/95 px-3 text-sm font-medium text-[hsl(var(--foreground))] shadow-xl backdrop-blur hover:bg-[hsl(var(--accent))] active:cursor-grabbing"
          title="Bridge 事件调试（可拖动到任意边缘）"
        >
          <span className="text-base">🌉</span>
          <span className="tabular-nums">{events.length}</span>
          {rejectedCount > 0 ? (
            <span className="rounded bg-red-500/15 px-1 text-xs text-red-500 tabular-nums">
              {rejectedCount}
            </span>
          ) : null}
        </button>
      </motion.div>
      {open && typeof document !== "undefined"
        ? createPortal(
            <BridgeDevtoolsPanel
              onClose={() => setOpen(false)}
              tab={tab}
              setTab={setTab}
              search={search}
              setSearch={setSearch}
              enabled={enabled}
              setEnabled={setEnabled}
              events={filtered}
              totalEvents={events}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              counts={counts}
              iframes={iframes}
              onClear={clear}
            />,
            document.body,
          )
        : null}
    </>
  )
}

interface PanelProps {
  onClose: () => void
  tab: SideTab
  setTab: (t: SideTab) => void
  search: string
  setSearch: (s: string) => void
  enabled: Set<BridgeEventDirection>
  setEnabled: (s: Set<BridgeEventDirection>) => void
  events: BridgeEventRecord[]
  totalEvents: BridgeEventRecord[]
  expandedId: string | null
  setExpandedId: (id: string | null) => void
  counts: { agent: number; host: number; perIframe: Record<string, number> }
  iframes: Array<{ key: string; label: string; getContentWindow: () => Window | null }>
  onClear: () => void
}

function BridgeDevtoolsPanel(props: PanelProps) {
  const {
    onClose,
    tab,
    setTab,
    search,
    setSearch,
    enabled,
    setEnabled,
    events,
    totalEvents,
    expandedId,
    setExpandedId,
    counts,
    iframes,
    onClear,
  } = props

  const toggleDirection = (d: BridgeEventDirection) => {
    const next = new Set(enabled)
    if (next.has(d)) next.delete(d)
    else next.add(d)
    setEnabled(next)
  }

  return (
    <div className="fixed inset-0 z-[9999] flex items-end justify-end">
      <button
        type="button"
        aria-label="关闭调试面板"
        className="absolute inset-0 bg-black/20"
        onClick={onClose}
      />
      <div
        className="relative flex h-[85vh] w-full max-w-[720px] flex-col overflow-hidden rounded-t-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <span>🌉 Bridge 事件调试</span>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {totalEvents.length} / 500
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="rounded px-2 py-1 text-xs hover:bg-[hsl(var(--accent))]"
              onClick={() =>
                downloadJson(`bridge-events-${Date.now()}.json`, totalEvents)
              }
            >
              导出 JSON
            </button>
            <button
              type="button"
              className="rounded px-2 py-1 text-xs hover:bg-[hsl(var(--accent))]"
              onClick={onClear}
            >
              清空
            </button>
            <button
              type="button"
              className="rounded px-2 py-1 text-xs hover:bg-[hsl(var(--accent))]"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </header>

        <nav className="flex items-center gap-1 overflow-x-auto border-b border-[hsl(var(--border))] px-3 py-2 text-xs">
          <TabButton active={tab === "agent"} onClick={() => setTab("agent")}>
            Agent 侧 ({counts.agent})
          </TabButton>
          <TabButton active={tab === "host"} onClick={() => setTab("host")}>
            Host 全部 ({counts.host})
          </TabButton>
          {iframes.map((f) => (
            <TabButton
              key={f.key}
              active={tab === f.key}
              onClick={() => setTab(f.key)}
              title={f.label}
            >
              📄 {f.label.length > 16 ? `${f.label.slice(0, 16)}…` : f.label} (
              {counts.perIframe[f.key] ?? 0})
            </TabButton>
          ))}
        </nav>

        <div className="flex flex-wrap items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2 text-xs">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索 action / payload / note…"
            className="min-w-[160px] flex-1 rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1"
          />
          {ALL_DIRECTIONS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={enabled.has(d)}
                onChange={() => toggleDirection(d)}
              />
              <span>{DIRECTION_LABEL[d]}</span>
            </label>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {events.length === 0 ? (
            <div className="p-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
              无匹配事件
            </div>
          ) : (
            <ul className="divide-y divide-[hsl(var(--border))]">
              {events.map((e) => (
                <EventRow
                  key={e.id}
                  event={e}
                  expanded={expandedId === e.id}
                  onToggle={() => setExpandedId(expandedId === e.id ? null : e.id)}
                />
              ))}
            </ul>
          )}
        </div>

        <ManualSendBar tab={tab} iframes={iframes} />
      </div>
    </div>
  )
}

function TabButton(props: {
  active: boolean
  onClick: () => void
  title?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      title={props.title}
      className={`whitespace-nowrap rounded px-2 py-1 ${
        props.active
          ? "bg-[hsl(var(--accent))] font-semibold"
          : "hover:bg-[hsl(var(--accent))]/50"
      }`}
    >
      {props.children}
    </button>
  )
}

function EventRow({
  event,
  expanded,
  onToggle,
}: {
  event: BridgeEventRecord
  expanded: boolean
  onToggle: () => void
}) {
  return (
    <li
      className={`px-3 py-1.5 text-xs ${event.rejected ? "bg-red-500/5" : ""}`}
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 text-left"
      >
        <span className="w-[90px] font-mono tabular-nums text-[hsl(var(--muted-foreground))]">
          {formatTime(event.ts)}
        </span>
        <span
          className={`w-[120px] font-mono ${
            event.side === "agent" ? "text-blue-500" : "text-purple-500"
          }`}
        >
          {DIRECTION_LABEL[event.direction]}
        </span>
        <span className="flex-1 truncate font-semibold">{event.action}</span>
        {event.rejected ? (
          <span className="rounded bg-red-500/20 px-1.5 text-[10px] text-red-500">
            rejected
          </span>
        ) : null}
        <span className="text-[hsl(var(--muted-foreground))]">{expanded ? "▼" : "▶"}</span>
      </button>
      {expanded ? (
        <div className="mt-2 space-y-1 pl-[90px] font-mono">
          {event.note ? (
            <div className="text-red-500">note: {event.note}</div>
          ) : null}
          {event.iframeLabel ? (
            <div className="text-[hsl(var(--muted-foreground))]">
              iframe: {event.iframeLabel}
            </div>
          ) : null}
          {event.meta ? (
            <pre className="whitespace-pre-wrap break-words text-[hsl(var(--muted-foreground))]">
              meta: {safeStringify(event.meta, 2)}
            </pre>
          ) : null}
          <pre className="whitespace-pre-wrap break-words">
            payload: {safeStringify(event.payload, 2)}
          </pre>
        </div>
      ) : null}
    </li>
  )
}

function ManualSendBar({
  tab,
  iframes,
}: {
  tab: SideTab
  iframes: Array<{ key: string; label: string; getContentWindow: () => Window | null }>
}) {
  const [action, setAction] = useState("")
  const [payloadText, setPayloadText] = useState("{}")
  const [error, setError] = useState<string | null>(null)
  const [targetKey, setTargetKey] = useState<string>("")

  const effectiveSide: BridgeEventSide = tab === "agent" ? "agent" : "host"

  const send = () => {
    setError(null)
    let payload: unknown
    try {
      payload = payloadText.trim() ? JSON.parse(payloadText) : undefined
    } catch (err) {
      setError(`payload JSON 解析失败: ${(err as Error).message}`)
      return
    }
    if (!action.trim()) {
      setError("action 不能为空")
      return
    }

    if (effectiveSide === "agent") {
      // 模拟 host → agent：直接 dispatch 到 window，parent-bridge 监听器会收到
      window.postMessage(
        {
          __bladeBridge: true,
          direction: "host-to-agent",
          action,
          payload,
          meta: { timestamp: Date.now(), injectedBy: "devtools" },
        },
        "*",
      )
      return
    }

    // host 侧：发送给某个 iframe
    const target = tab !== "host" && tab !== "agent" ? tab : targetKey
    const entry = iframes.find((f) => f.key === target)
    if (!entry) {
      setError("请选择目标 iframe")
      return
    }
    const win = entry.getContentWindow()
    if (!win) {
      setError("目标 iframe contentWindow 为空（可能未加载）")
      return
    }
    win.postMessage(
      {
        __resourceBridge: true,
        direction: "host-to-iframe",
        event: action,
        action,
        payload,
      },
      "*",
    )
    tapBridgeEvent({
      side: "host",
      direction: "host-to-iframe",
      action,
      payload,
      iframeKey: entry.key,
      iframeLabel: entry.label,
      note: "injected by devtools",
    })
  }

  return (
    <div className="border-t border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-3 py-2">
      <div className="mb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
        手动发送 envelope（{effectiveSide === "agent" ? "模拟 host → agent" : "host → iframe"}）
      </div>
      <div className="flex flex-wrap items-start gap-2 text-xs">
        {effectiveSide === "host" && tab === "host" ? (
          <select
            value={targetKey}
            onChange={(e) => setTargetKey(e.target.value)}
            className="rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1"
          >
            <option value="">选择 iframe…</option>
            {iframes.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label}
              </option>
            ))}
          </select>
        ) : null}
        <input
          value={action}
          onChange={(e) => setAction(e.target.value)}
          placeholder="action（如 addContext / theme）"
          className="min-w-[140px] flex-1 rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1"
        />
        <input
          value={payloadText}
          onChange={(e) => setPayloadText(e.target.value)}
          placeholder='payload JSON（如 {"foo":1}）'
          className="min-w-[180px] flex-[2] rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1 font-mono"
        />
        <button
          type="button"
          onClick={send}
          className="rounded bg-[hsl(var(--primary))] px-3 py-1 text-[hsl(var(--primary-foreground))] hover:opacity-90"
        >
          发送
        </button>
      </div>
      {error ? <div className="mt-1 text-xs text-red-500">{error}</div> : null}
    </div>
  )
}
