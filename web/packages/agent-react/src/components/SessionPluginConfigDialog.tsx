import type {
  BladeClient,
  SessionPlugin,
  SessionPluginConfigError,
  SessionPluginConfigState,
} from "@blade-hq/agent-client"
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
  return <ConfigDialogState key={`${sessionId}:${plugin.name}`} client={client} sessionId={sessionId} plugin={plugin} {...props} />
}

function ConfigDialogState({
  client,
  sessionId,
  plugin,
  onSaved,
  onClose,
}: SessionPluginConfigDialogProps) {
  const [config, setConfig] = useState<SessionPluginConfigState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<SessionPluginConfigError[]>([])
  const alive = useRef(true)
  const generation = useRef(0)

  const load = async () => {
    const current = ++generation.current
    setLoading(true)
    setLoadFailure(null)
    try {
      const { config: state } = await client.sessions.getSessionPluginConfig(sessionId, plugin.name)
      if (!alive.current || generation.current !== current) return
      setConfig(state)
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
  }, [client, sessionId, plugin.name])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const save = async (draft: SessionPluginConfigDraft) => {
    if (!config) return
    const current = generation.current
    setSaving(true)
    setFailure(null)
    setFieldErrors([])
    try {
      const { config: state } = await client.sessions.updateSessionPluginConfig(sessionId, plugin.name, {
        expected_revision: config.revision,
        set: draft.set,
        remove: draft.remove,
      })
      if (!alive.current || generation.current !== current) return
      setConfig(state)
      onSaved?.(state)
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      {/* 原生 dialog 满足语义要求；用非模态的 open + 静态定位，让它像普通块一样
          参与外层 flex 居中，外观与遮罩都由这一层控制，不依赖 UA 的模态层。 */}
      <dialog
        open
        aria-modal="true"
        aria-label={`${sessionPluginLabel(plugin)} 配置`}
        style={{ position: "static" }}
        className="max-h-[80vh] w-full max-w-md overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-4 text-[hsl(var(--popover-foreground))] shadow-lg"
      >
        <div className="mb-3 flex items-center gap-2">
          <SessionPluginIcon client={client} sessionId={sessionId} plugin={plugin} />
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={sessionPluginLabel(plugin)}>
            {sessionPluginLabel(plugin)}
          </span>
          <button type="button" aria-label="关闭" className="shrink-0 text-xs underline" onClick={onClose}>
            关闭
          </button>
        </div>
        {loading ? <p className="text-xs text-[hsl(var(--muted-foreground))]">正在读取配置…</p> : null}
        {loadFailure ? (
          <div className="space-y-2 text-xs">
            <p>{loadFailure}</p>
            <button type="button" className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : null}
        {config && !loading ? (
          <SessionPluginConfigForm
            key={config.revision ?? "unconfigured"}
            config={config}
            submitting={saving}
            errors={fieldErrors}
            failure={failure}
            onSubmit={(draft) => void save(draft)}
            onCancel={onClose}
          />
        ) : null}
      </dialog>
    </div>
  )
}
