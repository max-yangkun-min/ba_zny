import type {
  BladeClient,
  SessionPlugin,
  SessionPluginConfigError,
  SessionPluginConfigState,
} from "@blade-hq/agent-client/internal"
import { useEffect, useRef, useState } from "react"
import { SessionPluginConfigForm, type SessionPluginConfigDraft } from "./SessionPluginConfigForm"
import { SessionPluginIcon, sessionPluginLabel } from "./SessionPluginIcon"

export interface SessionPluginConfigDialogProps {
  client: BladeClient
  sessionId: string
  plugin: Pick<SessionPlugin, "name" | "display_name" | "icon">
  /** Called after every successful save with the freshly published state. */
  onSaved?: (state: SessionPluginConfigState) => void
  onClose: () => void
}

interface FailureDetail {
  message?: string
  errors?: SessionPluginConfigError[]
  code?: string
}

/** The server never echoes submitted values; read only the located reasons. */
async function readFailure(error: unknown): Promise<FailureDetail> {
  const response = (error as { response?: Response } | undefined)?.response
  if (!response || typeof response.json !== "function") {
    return { message: "配置未保存，请稍后重试" }
  }
  try {
    const body = (await response.json()) as { detail?: string | FailureDetail }
    const detail = body?.detail
    if (typeof detail === "string") return { message: detail }
    if (detail && typeof detail === "object") {
      return {
        message: detail.message ?? "配置未保存，请检查填写内容",
        errors: Array.isArray(detail.errors) ? detail.errors : undefined,
        code: detail.code,
      }
    }
  } catch {
    // 响应体不可读时只给稳定文案，不把原始内容带进界面。
  }
  return { message: "配置未保存，请稍后重试" }
}

export function SessionPluginConfigDialog({
  client,
  sessionId,
  plugin,
  ...props
}: SessionPluginConfigDialogProps) {
  return (
    <ConfigDialogState
      key={`${sessionId}:${plugin.name}`}
      client={client}
      sessionId={sessionId}
      plugin={plugin}
      {...props}
    />
  )
}

function ConfigDialogState({
  client,
  sessionId,
  plugin,
  onSaved,
  onClose,
}: SessionPluginConfigDialogProps) {
  const [host, setHost] = useState<{ state: string; digest: string; revision: string; reason: string; restarts: number; recent?: string[] } | null>(null)
 const [restarting, setRestarting] = useState(false)
 const [scope, setScope] = useState<"personal" | "global">("personal")
  const waitingForHost = host?.state === "starting" || host?.state === "updating"
  useEffect(() => {
    if (!waitingForHost) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const next = await client.sessions.getSessionPluginConfig(sessionId, plugin.name, { signal: abort.signal }, scope)
        if (!abort.signal.aborted) setHost(next.host ?? null)
      } catch {
        // Preserve the last business status while the connection recovers.
      }
      if (!abort.signal.aborted) timer = setTimeout(refresh, 2000)
    }
    timer = setTimeout(refresh, 2000)
    return () => { abort.abort(); clearTimeout(timer) }
  }, [client, sessionId, plugin.name, scope, waitingForHost])
  const [canConfigureGlobal, setCanConfigureGlobal] = useState(false)
  const [config, setConfig] = useState<SessionPluginConfigState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<SessionPluginConfigError[]>([])
  const [formVersion, setFormVersion] = useState(0)
  const alive = useRef(true)
  const generation = useRef(0)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const element = dialog.current
    if (!element || element.open) return
    if (typeof element.showModal === "function") element.showModal()
    else element.setAttribute("open", "")
  }, [])

  const load = async () => {
    const current = ++generation.current
    setLoading(true)
    setLoadFailure(null)
    try {
      const { config: state, can_configure_global,host: hostState } = await client.sessions.getSessionPluginConfig(sessionId, plugin.name, undefined, scope)
      if (!alive.current || generation.current !== current) return
      setCanConfigureGlobal(can_configure_global ?? false)
 setHost(hostState ?? null)
      setConfig(state)
      setFormVersion((value) => value + 1)
    } catch (error) {
      if (!alive.current || generation.current !== current) return
      const detail = await readFailure(error)
      if (!alive.current || generation.current !== current) return
      setLoadFailure(detail.message ?? "配置暂不可用")
    } finally {
      if (alive.current && generation.current === current) setLoading(false)
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: 会话或插件变化就是新的读取生命周期。
  useEffect(() => {
    alive.current = true
    setConfig(null)
    setFailure(null)
    setFieldErrors([])
    void load()
    return () => {
      alive.current = false
      generation.current++
    }
  }, [client, sessionId, plugin.name, scope])

  const save = async (draft: SessionPluginConfigDraft) => {
    if (!config) return
    const current = generation.current
    setSaving(true)
    setFailure(null)
    setFieldErrors([])
    try {
      const { config: state } = await client.sessions.updateSessionPluginConfig(
        sessionId,
        plugin.name,
        {
          expected_revision: config.revision,
          set: draft.set,
          remove: draft.remove,
        },
        undefined,
        scope,
      )
      if (!alive.current || generation.current !== current) return
      setConfig(state)
      setFormVersion((value) => value + 1)
      if (scope === "personal") onSaved?.(state)
    } catch (error) {
      if (!alive.current || generation.current !== current) return
      const detail = await readFailure(error)
      if (!alive.current || generation.current !== current) return
      setFailure(detail.message ?? "配置未保存，请稍后重试")
      setFieldErrors(detail.errors ?? [])
      if (detail.code === "plugin_config_conflict") await load()
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  return (
    <>
      <style>{".blade-plugin-dialog::backdrop { background: rgb(0 0 0 / 40%); }"}</style>
      <dialog
        ref={dialog}
        aria-modal="true"
        aria-label={`${sessionPluginLabel(plugin)} 配置`}
        onCancel={(event) => {
          event.preventDefault()
          onClose()
        }}
        // 原生 <dialog> 的 Esc 只在它自己拿到按键时才发 cancel；嵌在 Popover 里时
        // 上层的关闭逻辑会先吃掉这次按键，于是"按 Esc 什么也没发生"。模态框必须能
        // 用 Esc 关掉，所以这里自己接一次（重复触发无害，onClose 是幂等的）。
        onKeyDown={(event) => {
          if (event.key !== "Escape") return
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }}
        style={{
          position: "fixed",
          inset: 0,
          margin: "auto",
          boxSizing: "border-box",
          width: "min(448px, calc(100% - 32px))",
        }}
        className="blade-plugin-dialog max-h-[80vh] overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-4 text-[hsl(var(--popover-foreground))] shadow-lg"
      >
        <div className="mb-3 flex items-center gap-2">
          <SessionPluginIcon client={client} sessionId={sessionId} plugin={plugin} />
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium"
            title={sessionPluginLabel(plugin)}
          >
            {sessionPluginLabel(plugin)}
          </span>
          <button
            type="button"
            aria-label="关闭"
            className="shrink-0 text-xs underline"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
        {canConfigureGlobal ? (
          <div className="mb-3 flex gap-2 text-xs">
            <button type="button" disabled={saving} aria-pressed={scope === "personal"} onClick={() => setScope("personal")}>我的登录</button>
            <button type="button" disabled={saving} aria-pressed={scope === "global"} onClick={() => setScope("global")}>组织共享配置</button>
          </div>
        ) : null}
        {host ? <div className="mb-3 space-y-1 text-xs">
          <p>服务：{host.reason} · 已恢复 {host.restarts} 次</p>
          {canConfigureGlobal ? <>
            <p className="break-all text-[hsl(var(--muted-foreground))]">包摘要：{host.digest} · 配置：{host.revision}</p>
            <button type="button" disabled={restarting || saving} onClick={() => {
              setRestarting(true)
              void client.sessions.restartSessionPluginHost(sessionId, plugin.name)
                .then(() => load()).catch(() => setFailure("服务暂时不可用，请稍后重试"))
                .finally(() => { if (alive.current) setRestarting(false) })
            }}>{restarting ? "正在重启…" : "重启服务"}</button>
            {host.recent?.length ? <details><summary>最近活动</summary>{host.recent.map((line, index) => <p key={`${index}-${line}`}>{line}</p>)}</details> : null}
          </> : null}
        </div> : null}
        {scope === "personal" && config?.auth_status === "expired" ? <p className="mb-2 text-xs">登录已过期，请重新填写</p> : null}
        {scope === "personal" && config?.global_ready === false ? <p className="mb-2 text-xs">请联系管理员填写共享配置</p> : null}
        {scope === "global" ? <p className="mb-2 text-xs">共享密钥用于插件服务。命令类插件的沙盒代码可以读取它；需保密时请使用托管服务。</p> : null}
        {loading ? (
          <p className="text-xs text-[hsl(var(--muted-foreground))]">正在读取配置…</p>
        ) : null}
        {loadFailure ? (
          <div className="space-y-2 text-xs">
            <p>{loadFailure}</p>
            <button
              type="button"
              className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1"
              onClick={() => void load()}
            >
              重试
            </button>
          </div>
        ) : null}
        {config && !loading ? (
          <SessionPluginConfigForm
            key={formVersion}
            config={config}
            submitting={saving}
            errors={fieldErrors}
            failure={failure}
            onSubmit={(draft) => void save(draft)}
            onCancel={onClose}
          />
        ) : null}
      </dialog>
    </>
  )
}
