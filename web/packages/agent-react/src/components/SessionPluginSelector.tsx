import type {
  BladeClient,
  SessionPlugin,
  SessionPluginActivation,
  SessionPluginConfigState,
} from "@blade-hq/agent-client"
import { useEffect, useRef, useState } from "react"
import { SessionPluginConfigDialog } from "./SessionPluginConfigDialog"
import { SessionPluginIcon, sessionPluginLabel } from "./SessionPluginIcon"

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
  const [configuring, setConfiguring] = useState<SessionPlugin | null>(null)
  // 选择/配置回调需要读到最新的一行，而不是闭包捕获的那一次渲染。
  const latestPlugins = useRef<SessionPlugin[]>(plugins)
  latestPlugins.current = plugins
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
    setConfiguring(null)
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
        setConfiguring((current) => {
          const fresh = result.plugins.find((item) => item.name === current?.name)
          return current && fresh ? { ...current, display_name: fresh.display_name, icon: fresh.icon } : current
        })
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
      if (plugin.active && plugin.status === "required") {
        // 首次激活缺配置的插件：保留选择并立刻让用户填写，不建立 MCP 连接。
        const row = latestPlugins.current.find((item) => item.name === plugin.name)
        if (row) setConfiguring({ ...row, ...plugin })
      }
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

  const finishPreparation = async (name: string, state: SessionPluginConfigState) => {
    setPlugins((current) => current.map((item) => item.name === name ? { ...item, config: state.state } : item))
    const row = latestPlugins.current.find((item) => item.name === name)
    // 保存与首次准备是两件事：只有「仍选中且准备尚未完成」才继续首次准备，
    // 已经跑起来的插件再保存配置不会顺手重启 MCP。
    if (row?.active && row.status === "required" && state.state === "configured") {
      await select(name, true)
      return
    }
    await load()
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
            <span className="flex min-w-0 items-center gap-2">
              <SessionPluginIcon client={client} sessionId={sessionId} plugin={plugin} />
              {/* 长中文名截断但仍可查到完整名称，勾选框不挤占文字。 */}
              <span className="min-w-0 truncate" title={sessionPluginLabel(plugin)}>{sessionPluginLabel(plugin)}</span>
            </span>
            <input type="checkbox" className="shrink-0" checked={plugin.active} disabled={(busy && !plugin.active) || (!plugin.installed && !plugin.active)}
              onChange={(event) => void select(plugin.name, event.target.checked)}
              aria-label={`${plugin.name} 会话激活`} />
          </label>
          {plugin.status === "required" ? <div className="text-[hsl(var(--muted-foreground))]">
            {plugin.reason || "还需要填写配置"}
            <button type="button" disabled={busy} onClick={() => setConfiguring(plugin)} className="ml-2 underline">填写配置</button>
          </div> : plugin.active && plugin.status !== "valid" ? <div className="text-[hsl(var(--muted-foreground))]">
            {plugin.reason || "插件暂不可用"}
            <button type="button" disabled={busy} onClick={() => void select(plugin.name, true)} className="ml-2 underline">重试</button>
          </div> : plugin.config && plugin.config !== "not_required" ? <div className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
            {configSummary(plugin.config) ? <span>{configSummary(plugin.config)}</span> : null}
            <button type="button" disabled={!sessionId} onClick={() => setConfiguring(plugin)} className="underline">配置</button>
          </div> : null}
        </div>)}
        {mutationError ? <div>操作未完成，请重试</div> : null}
      </div> : null}
      {configuring ? <SessionPluginConfigDialog
        client={client}
        sessionId={sessionId}
        plugin={configuring}
        onSaved={(state) => void finishPreparation(configuring.name, state)}
        onClose={() => setConfiguring(null)}
      /> : null}
    </div>
  )
}

/**
 * List-level wording; the authoritative state comes from the config API.
 *
 * `unchecked` deliberately has no wording: the list never reads the user's
 * Home, so claiming anything there — even "not checked" — is noise. The entry
 * point is the button.
 */
function configSummary(state: string): string | null {
  if (state === "configured") return "配置已保存"
  if (state === "required") return "还需要填写配置"
  if (state === "error") return "配置声明有问题"
  return null
}
