import type { AgentSession, BladeClient, SessionDefinition } from "@blade-hq/agent-client"
import { ChatView } from "@blade-hq/agent-react"
import { useEffect, useImperativeHandle, useMemo, useState, type Ref } from "react"

export interface AssistantPaneHandle {
  attach(label: string, payload: unknown): Promise<void>
  readonly ready: boolean
}

export interface AssistantPaneProps {
  client: BladeClient | null
  baseUrl: string
  onSaveBaseUrl?: (value: string) => void
  onResetBaseUrl?: () => void
  title?: string
  intro?: string
  intent?: string
  session?: Pick<SessionDefinition, "skills" | "solution" | "config">
  commands?: Record<string, (payload: unknown) => void>
  ref?: Ref<AssistantPaneHandle>
}

const STYLE_ID = "blade-assistant-pane-style"
const CSS = `
.bap{--bap-ink:#16130f;--bap-soft:#5f584d;--bap-faint:#9b9387;--bap-rule:#e4dfd4;--bap-sunk:#f2efe8;
 --bap-accent:#1457ff;--bap-accent-soft:#edf2ff;--bap-ok:#1f7a4d;--bap-danger:#b3361f;--bap-danger-soft:#fbeeea;
 display:flex;flex-direction:column;height:100%;min-width:0;background:#fff;color:var(--bap-ink);
 font-family:"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",system-ui,sans-serif}
.bap *{box-sizing:border-box}
.bap button{font:inherit;cursor:pointer}
.bap-head{display:flex;align-items:center;gap:12px;padding:22px 24px 16px;border-bottom:1px solid var(--bap-rule)}
.bap-head h2{font-family:"Songti SC","STSong","Noto Serif CJK SC",Georgia,serif;font-size:22px;font-weight:600;margin:0}
.bap-grow{flex:1}
.bap-pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--bap-soft);padding:4px 10px;
 border:1px solid var(--bap-rule);border-radius:999px;white-space:nowrap}
.bap-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--bap-faint)}
.bap-pill[data-state=ok]{color:var(--bap-ok);border-color:#cfe6da}
.bap-pill[data-state=ok]::before{background:var(--bap-ok)}
.bap-pill[data-state=bad]{color:var(--bap-danger);border-color:#f0cfc7}
.bap-pill[data-state=bad]::before{background:var(--bap-danger)}
.bap-btn{padding:8px 14px;font-size:13px;color:var(--bap-ink);background:#fff;border:1px solid var(--bap-rule);
 border-radius:6px;transition:border-color .15s}
.bap-btn:hover:not(:disabled){border-color:var(--bap-ink)}
.bap-btn:disabled{color:var(--bap-faint);cursor:default}
.bap-primary{padding:10px 20px;font-size:14px;color:#fff;background:var(--bap-ink);border:0;border-radius:6px;
 white-space:nowrap;transition:background .15s}
.bap-primary:hover:not(:disabled){background:var(--bap-accent)}
.bap-primary:disabled{background:var(--bap-faint);cursor:default}
.bap-settings{overflow:hidden;max-height:0;transition:max-height .28s ease;border-bottom:1px solid transparent}
.bap-settings[data-open=true]{max-height:420px;border-bottom-color:var(--bap-rule)}
.bap-panel{padding:18px 24px 22px;background:var(--bap-sunk)}
.bap-hint{margin:0 0 14px;font-size:13px;line-height:1.65;color:var(--bap-soft)}
.bap-field{display:block;margin-bottom:12px}
.bap-field>span{display:block;font-size:12px;color:var(--bap-soft);margin-bottom:5px}
.bap-field input{width:100%;padding:9px 11px;font:inherit;font-size:14px;color:var(--bap-ink);background:#fff;
 border:1px solid var(--bap-rule);border-radius:6px;outline:none;transition:border-color .15s,box-shadow .15s}
.bap-field input:focus{border-color:var(--bap-accent);box-shadow:0 0 0 3px var(--bap-accent-soft)}
.bap-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.bap-welcome{flex:1;padding:24px;display:flex;flex-direction:column;justify-content:center;gap:14px}
.bap-welcome h3{font-family:"Songti SC","STSong",Georgia,serif;font-size:19px;font-weight:600;margin:0}
.bap-welcome p{margin:0;font-size:14px;line-height:1.7;color:var(--bap-soft)}
.bap-alert{margin:0;font-size:13px;line-height:1.6;color:var(--bap-danger);white-space:pre-wrap}
.bap-slot{flex:1;min-height:0;display:flex}
`

function useStyleOnce() {
  useEffect(() => {
    if (document.getElementById(STYLE_ID)) return
    const el = document.createElement("style")
    el.id = STYLE_ID
    el.textContent = CSS
    document.head.append(el)
  }, [])
}

async function assertIsBladeAgent(url: string) {
  let resp: Response
  try {
    resp = await fetch(`${url}/api/version`)
  } catch {
    throw new Error(`连不上 ${url}，检查地址和端口是否正确`)
  }
  if (!resp.ok) {
    throw new Error(
      `${url} 不是 Blade Agent 服务（/api/version 返回 ${resp.status}）。别填成 Blade OS 的地址，那是另一套接口。`,
    )
  }
}

export function AssistantPane({
  client,
  baseUrl,
  onSaveBaseUrl,
  onResetBaseUrl,
  title = "助手",
  intro = "它能看到你在页面上选了什么，也能反过来让页面跳到某一处。连接时会弹出授权页，点一下「允许并连接」就好。",
  intent = "业务助手",
  session: definition,
  commands,
  ref,
}: AssistantPaneProps) {
  useStyleOnce()
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [session, setSession] = useState<AgentSession | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState("")
  const [open, setOpen] = useState(!client)
  const [draft, setDraft] = useState(baUrlOrEmpty(baseUrl))

  const stableCommands = useMemo(() => commands ?? {}, [commands])

  useImperativeHandle(ref, () => ({
    async attach(label: string, payload: unknown) {
      await session?.attach(label, payload)
    },
    get ready() {
      return Boolean(session)
    },
  }))

  // 登录必须由用户点击触发，否则浏览器会拦掉授权弹窗。
  // 会话在这里显式创建，所以下面不给 ChatView 传 createOptions——传了会多出一个会话。
  async function connect() {
    if (!client) return setError("还没有配置 Blade Agent 服务地址")
    setConnecting(true)
    setError("")
    try {
      await assertIsBladeAgent(baseUrl)
      if (!client.hasToken()) await client.auth.login()
      const created = await client.sessions.create({ intent, ...(definition ?? {}) })
      setSessionId(created.sessionId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  const status = sessionId ? "已连接" : client ? "未连接" : "未配置"
  const state = sessionId ? "ok" : client ? undefined : "bad"

  return (
    <section className="bap">
      <div className="bap-head">
        <h2>{title}</h2>
        <span className="bap-grow" />
        <span className="bap-pill" data-state={state}>
          {status}
        </span>
        <button type="button" className="bap-btn" onClick={() => setOpen((v) => !v)}>
          设置
        </button>
      </div>

      <div className="bap-settings" data-open={open}>
        <div className="bap-panel">
          <p className="bap-hint">
            这一模式的浏览器直接连 Blade，靠点击登录授权，所以这里不需要也不该填任何密钥。
          </p>
          <label className="bap-field">
            <span>Blade Agent 服务地址</span>
            <input value={draft} placeholder="http://主机:8020" onChange={(e) => setDraft(e.target.value)} />
          </label>
          <div className="bap-row">
            <button
              type="button"
              className="bap-btn"
              onClick={() => {
                try {
                  onSaveBaseUrl?.(draft)
                } catch (err) {
                  setError(err instanceof Error ? err.message : "服务地址无效")
                }
              }}
            >
              保存
            </button>
            {onResetBaseUrl && (
              <button type="button" className="bap-btn" onClick={onResetBaseUrl}>
                恢复默认
              </button>
            )}
          </div>
        </div>
      </div>

      {sessionId ? (
        <div className="bap-slot">
          <ChatView sessionId={sessionId} onSessionReady={setSession} commands={stableCommands} />
        </div>
      ) : (
        <div className="bap-welcome">
          <h3>这个{title}能做什么</h3>
          <p>{intro}</p>
          <div className="bap-row">
            <button type="button" className="bap-primary" onClick={() => void connect()} disabled={connecting || !client}>
              {connecting ? "连接中…" : "连接助手"}
            </button>
          </div>
          {!client && <p className="bap-hint">先在右上角「设置」里填服务地址并保存。</p>}
          {error && (
            <p role="alert" className="bap-alert">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

function baUrlOrEmpty(value: string) {
  return value || ""
}
