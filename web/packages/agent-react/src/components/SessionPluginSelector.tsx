import type { BladeClient, SessionPlugin, SessionPluginActivation } from "@blade-hq/agent-client"
import { useEffect, useRef, useState } from "react"

export interface SessionPluginSelectorProps {
  client: BladeClient
  sessionId: string
  className?: string
  side?: "top" | "bottom"
  onChange?: (plugin: SessionPluginActivation) => void
}

/** Shared selector for AgentChat and the built-in Web; no external query provider required. */
export function SessionPluginSelector(props: SessionPluginSelectorProps) {
  return <PluginSelectorState key={props.sessionId} {...props} />
}

function PluginSelectorState({ client, sessionId, className, side = "bottom", onChange }: SessionPluginSelectorProps) {
  const [open, setOpen] = useState(false)
  const [plugins, setPlugins] = useState<SessionPlugin[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [listError, setListError] = useState(false)
  const [mutationError, setMutationError] = useState(false)
  const alive = useRef(true)
  const generation = useRef(0)
  const mutationGenerations = useRef(new Map<string, number>())
  const desiredActivations = useRef(new Map<string, boolean>())
  const pendingMutations = useRef(new Map<string, number>())
  const lifetime = useRef(0)
  const request = useRef<AbortController | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: A different client starts a new ownership scope.
  useEffect(() => {
    alive.current = true
    setPlugins([])
    setOpen(false)
    setLoading(false)
    setBusy(false)
    setListError(false)
    setMutationError(false)
    desiredActivations.current.clear()
    mutationGenerations.current.clear()
    pendingMutations.current.clear()
    return () => {
      alive.current = false
      lifetime.current++
      generation.current++
      request.current?.abort()
    }
  }, [client])

  const load = async () => {
    if (!alive.current) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const current = ++generation.current
    setLoading(true)
    setListError(false)
    try {
      const result = await client.sessions.listSessionPlugins(sessionId, { signal: controller.signal })
      if (alive.current && current === generation.current) {
        // A completed request for one plugin can refresh while another is
        // still optimistic. Keep that later intent cancellable until its own
        // server response determines the durable state.
        setPlugins(result.plugins.map((item) => {
          const pending = pendingMutations.current.has(item.name)
          const desired = desiredActivations.current.get(item.name)
          return pending && desired !== undefined ? { ...item, active: desired } : item
        }))
      }
    } catch {
      if (alive.current && current === generation.current && !controller.signal.aborted) setListError(true)
    } finally {
      if (alive.current && current === generation.current) setLoading(false)
    }
  }

  const select = async (name: string, active: boolean) => {
    desiredActivations.current.set(name, active)
    const currentLifetime = lifetime.current
    const currentMutation = (mutationGenerations.current.get(name) ?? 0) + 1
    mutationGenerations.current.set(name, currentMutation)
    pendingMutations.current.set(name, currentMutation)
    request.current?.abort()
    generation.current++
    setLoading(false)
    setBusy(true)
    setMutationError(false)
    // Selection is durable before preparation begins. Reflect it immediately
    // so a slow activation remains cancellable in both SDK and built-in Web.
    setPlugins((current) => current.map((item) => item.name === name ? { ...item, active } : item))
    try {
      const { plugin } = await client.sessions.setSessionPluginActivation(sessionId, name, active)
      if (!alive.current || currentLifetime !== lifetime.current) return
      if (currentMutation !== mutationGenerations.current.get(name)) {
        // Requests can commit at the server in a different order from their
        // responses. Re-submit the latest user intent when an older response
        // reveals it committed after a newer request.
        const desired = desiredActivations.current.get(name)
        if (desired !== undefined && desired !== plugin.active) void select(name, desired)
        return
      }
      pendingMutations.current.delete(name)
      setBusy(pendingMutations.current.size > 0)
      // A following BH refresh may fail. Preserve the committed choice and
      // preparation result while retaining the last known installation fact.
      setPlugins((current) => current.map((item) => item.name === plugin.name ? { ...item, ...plugin } : item))
      onChange?.(plugin)
      await load()
    } catch {
      if (alive.current && currentLifetime === lifetime.current && currentMutation === mutationGenerations.current.get(name)) {
        pendingMutations.current.delete(name)
        setBusy(pendingMutations.current.size > 0)
        setMutationError(true)
        void load()
      }
    }
  }

  return (
    <div className={`relative text-xs ${className ?? ""}`}>
      <button type="button" disabled={!sessionId} aria-expanded={open}
        onClick={() => { setOpen(!open); if (!open) void load() }}
        className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1">
        会话插件
      </button>
      {open ? <div className={`absolute left-0 z-40 my-2 max-h-72 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 text-[hsl(var(--popover-foreground))] shadow-lg ${side === "top" ? "bottom-full" : "top-full"}`}>
        {loading ? <div>正在获取插件…</div> : null}
        {listError ? <button type="button" onClick={() => void load()}>插件列表暂不可用，点击重试</button> : null}
        {!loading && !listError && !plugins.length ? <div>尚未安装插件</div> : null}
        {plugins.map((plugin) => <div key={plugin.name} className="py-1">
          <label className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate">{plugin.name}</span>
            <input type="checkbox" checked={plugin.active} disabled={(busy && !plugin.active) || (!plugin.installed && !plugin.active)}
              onChange={(event) => void select(plugin.name, event.target.checked)}
              aria-label={`${plugin.name} 会话激活`} />
          </label>
          {plugin.active && plugin.status !== "valid" ? <div className="text-[hsl(var(--muted-foreground))]">
            {plugin.reason || "插件暂不可用"}
            <button type="button" disabled={busy} onClick={() => void select(plugin.name, true)} className="ml-2 underline">重试</button>
          </div> : null}
        </div>)}
        {mutationError ? <div>操作未完成，请重试</div> : null}
      </div> : null}
    </div>
  )
}
