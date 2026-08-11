// 单文件组件，copy 走就能用：一整块助手面板（连接状态 + 设置 + 消息 + 干活过程 + 输入框）。
// 样式内置且限定在组件内部，不污染宿主页面；除了 react 没有别的依赖。
//
//   import { AgentChatPanel } from "./AgentChatPanel"
//
//   <AgentChatPanel
//     intro="它能帮你把客户反馈分类、改写话术。"
//     suggestions={["把这条反馈归到哪一类？"]}
//     settingsHint="模型服务由部署这套系统的同事提供。"
//     settingsFields={[{ id: "baseUrl", label: "服务地址" }, { id: "apiKey", label: "密钥", type: "password" }]}
//   />
//
// 它只认后端的一套 SSE 事件，模型和智能体两种后端都能接：
//   event: delta  {text}                 回答逐段长出来
//   event: step   {phase,name,failed}    智能体调用工具（没有就不发）
//   event: note   {title,detail,status}  其它过程提示
//   event: failed {error}                流已经开始之后才失败
//   event: done   {}
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react"

export interface ChatPanelField {
  /** 与后端 settings 的字段名一致 */
  id: string
  label: string
  /** password 的当前值只回掩码，组件从 `${id}Masked` 读 */
  type?: "text" | "password"
  placeholder?: string
  /** 填了就渲染成下拉：从这个接口取 { default, models:[{id,label}] }，取不到自动退回输入框 */
  optionsEndpoint?: string
}

export interface AgentChatPanelHandle {
  /** 把一段文字填进输入框（业务区点某一行时用） */
  prefill(text: string): void
  send(text: string): void
}

export interface AgentChatPanelProps {
  title?: string
  /** 空状态里那句"这个助手能做什么"，用业务语言写 */
  intro: string
  /** 空状态给的可点建议，别让用户对着空输入框发呆 */
  suggestions?: string[]
  settingsHint: string
  settingsFields: ChatPanelField[]
  /** 多一个"重开一段对话"按钮（智能体会话卡住时用得上） */
  resettable?: boolean
  endpoints?: { settings?: string; test?: string; chat?: string; reset?: string; bladeLogin?: string }
  /** 发消息时的请求体，默认 { message }；模式一要带整段历史就覆盖它 */
  buildChatBody?: (text: string, history: ChatMessage[]) => unknown
  ref?: Ref<AgentChatPanelHandle>
}

export interface ChatMessage {
  role: "user" | "assistant"
  content: string
}

interface SettingsResponse {
  configured?: boolean
  authMode?: "blade" | "custom"
  baseUrl?: string
  model?: string
  /** 后端配了 Blade 登录才有值 */
  bladeLogin?: { baseUrl: string } | null
  [key: string]: unknown
}

interface Step {
  key: string
  name: string
  state: "running" | "done" | "failed"
  detail?: string
}

interface Turn {
  id: number
  role: "user" | "assistant"
  text: string
  steps?: Step[]
  streaming?: boolean
  error?: string
  /** 失败时用它重发 */
  source?: string
}

const STYLE_ID = "blade-agent-chat-panel-style"
const CSS = `
.bacp { --bacp-ink:#16130f; --bacp-soft:#5f584d; --bacp-faint:#9b9387; --bacp-rule:#e4dfd4;
  --bacp-sunk:#f2efe8; --bacp-accent:#1457ff; --bacp-accent-soft:#edf2ff;
  --bacp-ok:#1f7a4d; --bacp-danger:#b3361f; --bacp-danger-soft:#fbeeea;
  --bacp-serif:"Songti SC","STSong","Noto Serif CJK SC",Georgia,serif;
  --bacp-mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  display:flex; flex-direction:column; height:100%; min-width:0; background:#fff; color:var(--bacp-ink);
  font-family:"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",system-ui,sans-serif; }
.bacp *{box-sizing:border-box}
.bacp button{font:inherit;cursor:pointer}
.bacp-head{display:flex;align-items:center;gap:12px;padding:22px 24px 16px;border-bottom:1px solid var(--bacp-rule)}
.bacp-head h2{font-family:var(--bacp-serif);font-size:22px;font-weight:600;margin:0}
.bacp-grow{flex:1}
.bacp-pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--bacp-soft);
  padding:4px 10px;border:1px solid var(--bacp-rule);border-radius:999px;white-space:nowrap}
.bacp-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--bacp-faint)}
.bacp-pill[data-state=ok]{color:var(--bacp-ok);border-color:#cfe6da}
.bacp-pill[data-state=ok]::before{background:var(--bacp-ok)}
.bacp-pill[data-state=bad]{color:var(--bacp-danger);border-color:#f0cfc7}
.bacp-pill[data-state=bad]::before{background:var(--bacp-danger)}
.bacp-btn{padding:8px 14px;font-size:13px;color:var(--bacp-ink);background:#fff;
  border:1px solid var(--bacp-rule);border-radius:6px;transition:border-color .15s}
.bacp-btn:hover:not(:disabled){border-color:var(--bacp-ink)}
.bacp-btn:disabled{color:var(--bacp-faint);cursor:default}
.bacp-send{padding:10px 20px;font-size:14px;color:#fff;background:var(--bacp-ink);border:0;border-radius:6px;
  white-space:nowrap;flex:none;transition:background .15s}
.bacp-send:hover:not(:disabled){background:var(--bacp-accent)}
.bacp-send:disabled{background:var(--bacp-faint);cursor:default}
.bacp-settings{overflow:hidden;max-height:0;transition:max-height .28s ease;border-bottom:1px solid transparent}
.bacp-settings[data-open=true]{max-height:480px;border-bottom-color:var(--bacp-rule)}
.bacp-panel{padding:18px 24px 22px;background:var(--bacp-sunk)}
.bacp-hint{margin:0 0 14px;font-size:13px;line-height:1.65;color:var(--bacp-soft)}
.bacp-field{display:block;margin-bottom:12px}
.bacp-field>span{display:block;font-size:12px;color:var(--bacp-soft);margin-bottom:5px}
.bacp-field input{width:100%;padding:9px 11px;font:inherit;font-size:14px;color:var(--bacp-ink);background:#fff;
  border:1px solid var(--bacp-rule);border-radius:6px;outline:none;transition:border-color .15s,box-shadow .15s}
.bacp-field input:focus,.bacp-field select:focus{border-color:var(--bacp-accent);box-shadow:0 0 0 3px var(--bacp-accent-soft)}
.bacp-field select{width:100%;padding:9px 11px;font:inherit;font-size:14px;color:var(--bacp-ink);background:#fff;
  border:1px solid var(--bacp-rule);border-radius:6px;outline:none;transition:border-color .15s,box-shadow .15s}
.bacp-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.bacp-out{margin-top:12px;padding:9px 11px;font-size:13px;line-height:1.55;border-radius:6px;background:#fff}
.bacp-out[data-error=true]{background:var(--bacp-danger-soft);color:var(--bacp-danger)}
.bacp-login{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.bacp-login-note{font-size:12px;color:var(--bacp-soft)}
.bacp-or{display:flex;align-items:center;gap:10px;margin:0 0 12px;font-size:12px;color:var(--bacp-faint)}
.bacp-or::before,.bacp-or::after{content:"";flex:1;height:1px;background:var(--bacp-rule)}
.bacp-log{flex:1;overflow-y:auto;padding:20px 24px;display:flex;flex-direction:column;gap:20px}
.bacp-welcome{margin:auto 0;padding:8px 0 24px}
.bacp-welcome h3{font-family:var(--bacp-serif);font-size:19px;font-weight:600;margin:0 0 8px}
.bacp-welcome p{margin:0 0 16px;font-size:14px;line-height:1.7;color:var(--bacp-soft)}
.bacp-label{font-size:12px;color:var(--bacp-faint);margin-bottom:8px}
.bacp-chips{display:flex;flex-direction:column;gap:8px}
.bacp-chip{text-align:left;padding:11px 14px;font-size:14px;line-height:1.5;color:var(--bacp-ink);
  background:var(--bacp-sunk);border:1px solid transparent;border-radius:8px;transition:border-color .15s,background .15s}
.bacp-chip:hover{background:#fff;border-color:var(--bacp-accent)}
.bacp-msg{animation:bacp-rise .24s ease both}
@keyframes bacp-rise{from{opacity:0;transform:translateY(6px)}}
.bacp-who{display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--bacp-soft);margin-bottom:7px}
.bacp-who::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--bacp-faint)}
.bacp-msg[data-role=user] .bacp-who::before{background:var(--bacp-accent)}
.bacp-body{font-size:14.5px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere}
.bacp-msg[data-role=user]{margin-left:12%}
.bacp-msg[data-role=user] .bacp-body{padding:11px 14px;background:var(--bacp-accent-soft);border-radius:10px 10px 2px 10px}
.bacp-msg[data-role=assistant] .bacp-body{padding-left:14px;border-left:2px solid var(--bacp-rule)}
.bacp-msg[data-error=true] .bacp-body{border-left-color:var(--bacp-danger);color:var(--bacp-danger)}
.bacp-msg[data-streaming=true] .bacp-body::after{content:"▌";margin-left:2px;color:var(--bacp-accent);
  animation:bacp-blink 1s steps(2) infinite}
@keyframes bacp-blink{50%{opacity:0}}
.bacp-steps{margin-bottom:10px;display:flex;flex-direction:column;gap:5px}
.bacp-step{font-size:12.5px;color:var(--bacp-soft);display:flex;align-items:baseline;gap:8px;animation:bacp-rise .2s ease both}
.bacp-step .dot{color:var(--bacp-faint)}
.bacp-step[data-state=running] .dot{color:var(--bacp-accent);animation:bacp-blink 1s steps(2) infinite}
.bacp-step[data-state=done] .dot{color:var(--bacp-ok)}
.bacp-step[data-state=failed],.bacp-step[data-state=failed] .dot{color:var(--bacp-danger)}
.bacp-step .name{font-family:var(--bacp-mono);font-size:12px}
.bacp-step .detail{color:var(--bacp-faint)}
.bacp-actions{display:flex;gap:10px;margin-top:8px;padding-left:16px}
.bacp-actions button{border:0;background:none;padding:0;font-size:12px;color:var(--bacp-faint)}
.bacp-actions button:hover{color:var(--bacp-accent)}
.bacp-composer{padding:14px 24px 20px;border-top:1px solid var(--bacp-rule)}
.bacp-box{display:flex;gap:10px;align-items:flex-end}
.bacp-box textarea{width:100%;resize:none;max-height:140px;line-height:1.6;padding:11px 13px;font:inherit;font-size:14px;
  color:var(--bacp-ink);background:#fff;border:1px solid var(--bacp-rule);border-radius:6px;outline:none;
  transition:border-color .15s,box-shadow .15s}
.bacp-box textarea:focus{border-color:var(--bacp-accent);box-shadow:0 0 0 3px var(--bacp-accent-soft)}
.bacp-tip{margin:8px 2px 0;font-size:11.5px;color:var(--bacp-faint)}
`

// 样式随组件走，copy 一个文件就够；重复挂载只注入一次
function useStyleOnce() {
  useEffect(() => {
    if (document.getElementById(STYLE_ID)) return
    const el = document.createElement("style")
    el.id = STYLE_ID
    el.textContent = CSS
    document.head.append(el)
  }, [])
}

/**
 * 弹窗走 Blade 授权页拿一次性 code，交给后端换 Key。
 * 协议对齐 server/routes/sdk_auth.py：authorize 弹窗 → postMessage 回 code → 后端兑换 PAT。
 * 浏览器只经手 code，密钥全程不进前端。
 */
async function loginWithBlade(baseUrl: string, endpoint: string): Promise<void> {
  // 不要用 crypto.randomUUID：应用常常跑在 http + 局域网 IP 上，那不是安全上下文，
  // randomUUID 直接不存在。getRandomValues 在非安全上下文也有。
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  const state = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  const clientOrigin = window.location.origin
  const url = new URL("/api/auth/sdk/authorize", baseUrl)
  url.searchParams.set("client_origin", clientOrigin)
  url.searchParams.set("state", state)
  // 必须由用户点击触发，否则浏览器会拦掉弹窗
  const popup = window.open(url.toString(), `blade-login-${state}`, "width=480,height=640")
  if (!popup) throw new Error("登录弹窗被浏览器拦截了，请允许本站打开弹窗后重试")

  const expectedOrigin = new URL(baseUrl).origin
  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("登录超时，请重试")), 5 * 60 * 1000)
    // 回调页是 postMessage 之后才自己关窗的，消息可能还在路上；立刻判失败会把
    // 成功的登录报成"窗口已关闭"。SDK 里有同样的回归测试，这里照它留一拍缓冲。
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    const watch = setInterval(() => {
      if (!popup.closed || closeTimer !== undefined) return
      closeTimer = setTimeout(() => finish(new Error("登录窗口已关闭，未完成授权")), 400)
    }, 500)
    function finish(err: Error | null, value?: string) {
      clearTimeout(timer)
      clearInterval(watch)
      if (closeTimer !== undefined) clearTimeout(closeTimer)
      window.removeEventListener("message", onMessage)
      if (err) reject(err)
      else resolve(value as string)
    }
    function onMessage(event: MessageEvent) {
      // 回调页在后端域名下，只信任来自它、且 state 匹配的消息
      if (event.origin !== expectedOrigin) return
      const data = event.data as {
        type?: string
        state?: string
        status?: string
        code?: string
        error?: string
      }
      if (data?.type !== "blade-agent:sdk-auth" || data.state !== state) return
      if (data.status === "denied") return finish(new Error("你拒绝了授权"))
      if (data.status !== "success" || !data.code) return finish(new Error(data.error || "授权失败"))
      finish(null, data.code)
    }
    window.addEventListener("message", onMessage)
  })

  const resp = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, state, clientOrigin }),
  })
  const data = await resp.json()
  if (!resp.ok) throw new Error(data.error || `换取失败（${resp.status}）`)
}

const DEFAULT_ENDPOINTS = {
  settings: "/api/settings",
  test: "/api/settings/test",
  chat: "/api/chat",
  reset: "/api/chat/reset",
  bladeLogin: "/api/settings/blade-login",
}

export function AgentChatPanel({
  title = "助手",
  intro,
  suggestions = [],
  settingsHint,
  settingsFields,
  resettable = false,
  endpoints,
  buildChatBody,
  ref,
}: AgentChatPanelProps) {
  useStyleOnce()
  const api = { ...DEFAULT_ENDPOINTS, ...(endpoints ?? {}) }

  const [turns, setTurns] = useState<Turn[]>([])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ text: string; state?: "ok" | "bad" }>({ text: "检查中" })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsMsg, setSettingsMsg] = useState<{ text: string; error?: boolean } | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [masks, setMasks] = useState<Record<string, string>>({})
  const [blade, setBlade] = useState<{ baseUrl: string } | null>(null)
  const [options, setOptions] = useState<Record<string, { id: string; label: string }[]>>({})
  const [authMode, setAuthMode] = useState<"blade" | "custom">("custom")
  const [draft, setDraft] = useState("")

  const logRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const nextId = useRef(1)
  // 历史给 buildChatBody 用；组件自身不假设后端要不要它
  const historyRef = useRef<ChatMessage[]>([])

  const scrollDown = useCallback(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  const call = useCallback(async (url: string, init?: RequestInit) => {
    const resp = await fetch(url, init)
    const data = await resp.json()
    // 失败时显示后端给的真实原因，不要换成一句"暂时无法使用"
    if (!resp.ok) throw new Error(data.error || `请求失败（${resp.status}）`)
    return data
  }, [])

  // 登录成功后也要再读一次，否则界面还停在"尚未配置"，用户看不出到底配了什么
  const refreshSettings = useCallback(async () => {
    const s: SettingsResponse = await call(api.settings)
    const next: Record<string, string> = {}
    const nextMasks: Record<string, string> = {}
    for (const f of settingsFields) {
      if (f.type === "password") nextMasks[f.id] = String(s[`${f.id}Masked`] ?? "")
      else next[f.id] = String(s[f.id] ?? "")
    }
    setValues(next)
    setMasks(nextMasks)
    setBlade(s.bladeLogin ?? null)
    setAuthMode(s.authMode ?? "custom")
    // 有候选列表的字段（比如模型）顺便拉一次，让用户从列表里选而不是手打
    for (const f of settingsFields) {
      if (!f.optionsEndpoint) continue
      try {
        const list = await call(f.optionsEndpoint)
        setOptions((prev) => ({ ...prev, [f.id]: list.models ?? [] }))
      } catch {
        // 拉不到就保持输入框
      }
    }
    return s
  }, [api.settings, call, settingsFields])

  useEffect(() => {
    void (async () => {
      try {
        const s = await refreshSettings()
        if (s.configured) {
          setStatus({ text: "已连接", state: "ok" })
        } else {
          setStatus({ text: "未配置", state: "bad" })
          setSettingsOpen(true)
          setSettingsMsg({ text: "还没有配置好，先填上面这些才能开始对话", error: true })
        }
      } catch (err) {
        setStatus({ text: "连不上", state: "bad" })
        setSettingsMsg({ text: (err as Error).message, error: true })
        setSettingsOpen(true)
      }
    })()
    // 只在挂载时读一次
  }, [])

  const send = useCallback(
    async (text: string) => {
      const content = text.trim()
      if (!content || busy) return
      setBusy(true)
      setDraft("")
      const userId = nextId.current++
      const botId = nextId.current++
      historyRef.current = [...historyRef.current, { role: "user", content }]
      setTurns((prev) => [
        ...prev,
        { id: userId, role: "user", text: content },
        { id: botId, role: "assistant", text: "", steps: [], streaming: true, source: content },
      ])
      requestAnimationFrame(scrollDown)

      const patch = (fn: (t: Turn) => Turn) =>
        setTurns((prev) => prev.map((t) => (t.id === botId ? fn(t) : t)))

      let answer = ""
      try {
        const resp = await fetch(api.chat, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            buildChatBody ? buildChatBody(content, historyRef.current) : { message: content },
          ),
        })
        // 还没进入流式就失败的，按普通 JSON 错误处理
        if (!resp.ok) throw new Error((await resp.json()).error || `请求失败（${resp.status}）`)

        const reader = resp.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const blocks = buffer.split("\n\n")
          buffer = blocks.pop() ?? ""
          for (const block of blocks) {
            const event = block.match(/^event: (.+)$/m)?.[1]
            const data = JSON.parse(block.match(/^data: (.+)$/m)?.[1] ?? "{}")
            // 流已经开始才出错，只能靠事件告诉前端；不要静默收场装作答完了
            if (event === "failed") throw new Error(data.error)
            if (event === "delta") {
              answer += data.text
              patch((t) => ({ ...t, text: answer }))
              requestAnimationFrame(scrollDown)
            }
            if (event === "step") {
              const state = data.phase === "start" ? "running" : data.failed ? "failed" : "done"
              const detail = data.phase === "start" ? "正在" : data.failed ? "失败" : "完成"
              patch((t) => {
                const steps = [...(t.steps ?? [])]
                const at = steps.findIndex((s) => s.key === data.name)
                const step: Step = { key: data.name, name: data.name, state, detail }
                if (at >= 0) steps[at] = step
                else steps.push(step)
                return { ...t, steps }
              })
              requestAnimationFrame(scrollDown)
            }
            if (event === "note") {
              patch((t) => ({
                ...t,
                steps: [
                  ...(t.steps ?? []),
                  {
                    key: `note-${(t.steps?.length ?? 0) + 1}`,
                    name: data.title,
                    state: data.status === "error" ? "failed" : "done",
                    detail: data.detail,
                  },
                ],
              }))
            }
          }
        }
        if (!answer) throw new Error("没有返回任何内容")
        historyRef.current = [...historyRef.current, { role: "assistant", content: answer }]
        patch((t) => ({ ...t, streaming: false }))
      } catch (err) {
        // 失败的这轮不进历史，否则下一轮会把半截回答当成事实
        historyRef.current = historyRef.current.slice(0, -1)
        setStatus({ text: "出错了", state: "bad" })
        patch((t) => ({ ...t, streaming: false, error: (err as Error).message }))
      } finally {
        setBusy(false)
        inputRef.current?.focus()
        requestAnimationFrame(scrollDown)
      }
    },
    [api.chat, buildChatBody, busy, scrollDown],
  )

  useImperativeHandle(ref, () => ({
    prefill(text: string) {
      setDraft(text)
      inputRef.current?.focus()
    },
    send(text: string) {
      void send(text)
    },
  }))

  async function save() {
    try {
      const body: Record<string, string> = {}
      for (const f of settingsFields) body[f.id] = f.type === "password" ? (values[f.id] ?? "") : (values[f.id] ?? "")
      const data = await call(api.settings, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const nextMasks = { ...masks }
      const nextValues = { ...values }
      for (const f of settingsFields) {
        if (f.type !== "password") continue
        nextMasks[f.id] = String(data[`${f.id}Masked`] ?? "")
        nextValues[f.id] = ""
      }
      setMasks(nextMasks)
      setValues(nextValues)
      await refreshSettings()
      setSettingsMsg({ text: "已保存" })
      setStatus({ text: "已连接", state: "ok" })
    } catch (err) {
      setSettingsMsg({ text: (err as Error).message, error: true })
    }
  }

  async function test() {
    setSettingsMsg({ text: "测试中…" })
    try {
      const data = await call(api.test, { method: "POST" })
      setSettingsMsg({ text: data.detail ? `连接正常，${data.detail}` : "连接正常" })
      setStatus({ text: "已连接", state: "ok" })
    } catch (err) {
      setSettingsMsg({ text: (err as Error).message, error: true })
      setStatus({ text: "连不上", state: "bad" })
    }
  }

  async function reset() {
    await call(api.reset, { method: "POST" })
    setTurns([])
    historyRef.current = []
    setSettingsMsg({ text: "已重开一段对话" })
  }

  return (
    <section className="bacp">
      <div className="bacp-head">
        <h2>{title}</h2>
        <span className="bacp-grow" />
        <span className="bacp-pill" data-state={status.state}>
          {status.text}
        </span>
        <button type="button" className="bacp-btn" onClick={() => setSettingsOpen((v) => !v)}>
          设置
        </button>
      </div>

      <div className="bacp-settings" data-open={settingsOpen}>
        <div className="bacp-panel">
          <p className="bacp-hint">{settingsHint}</p>

          {/* 默认这条路：点一下登录，Key 自动配好，用户一个字不用填 */}
          {blade && (
            <div className="bacp-login">
              <button
                type="button"
                className="bacp-send"
                onClick={async () => {
                  setSettingsMsg({ text: "正在打开登录页…" })
                  try {
                    await loginWithBlade(blade.baseUrl, api.bladeLogin)
                    // 立刻回读，把地址、模型和掩码显示出来——否则界面仍是"尚未配置"
                    const s = await refreshSettings()
                    // 登录成功不等于配齐了：拿到了密钥但没取到模型时仍然发不出消息，
                    // 这时候显示"已连接"会让用户对着一个必然失败的输入框
                    if (s.configured) {
                      setSettingsMsg({
                        text: `已用 Blade 账号配好：${s.baseUrl ?? ""} · ${s.model ?? ""}`,
                      })
                      setStatus({ text: "已连接", state: "ok" })
                    } else {
                      setSettingsMsg({
                        text: "已拿到凭据，但还差模型没选，下面选一个再开始",
                        error: true,
                      })
                    }
                  } catch (err) {
                    setSettingsMsg({ text: (err as Error).message, error: true })
                  }
                }}
              >
                用 Blade 账号登录
              </button>
              <span className="bacp-login-note">
                {authMode === "blade" ? "当前用的就是登录拿到的凭据" : "推荐：不用自己找密钥"}
              </span>
            </div>
          )}
          {blade && <div className="bacp-or">或者自己填</div>}

          {settingsFields.map((f) => (
            <label className="bacp-field" key={f.id}>
              <span>{f.label}</span>
              {options[f.id]?.length ? (
                <select
                  id={f.id}
                  value={values[f.id] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.id]: e.target.value }))}
                >
                  {!values[f.id] && <option value="">请选择</option>}
                  {options[f.id].map((o) => (
                    <option value={o.id} key={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={f.id}
                  type={f.type ?? "text"}
                  value={values[f.id] ?? ""}
                  placeholder={
                    f.type === "password"
                      ? masks[f.id]
                        ? `${masks[f.id]}（留空表示不修改）`
                        : "尚未配置"
                      : (f.placeholder ?? "")
                  }
                  onChange={(e) => setValues((v) => ({ ...v, [f.id]: e.target.value }))}
                />
              )}
            </label>
          ))}
          <div className="bacp-row">
            <button type="button" className="bacp-btn" onClick={() => void save()}>
              保存
            </button>
            <button type="button" className="bacp-btn" onClick={() => void test()}>
              测试连接
            </button>
            {resettable && (
              <button type="button" className="bacp-btn" onClick={() => void reset()}>
                重开一段对话
              </button>
            )}
          </div>
          {settingsMsg && (
            <div className="bacp-out" data-error={settingsMsg.error ?? false}>
              {settingsMsg.text}
            </div>
          )}
        </div>
      </div>

      <div className="bacp-log" ref={logRef}>
        {turns.length === 0 && (
          <div className="bacp-welcome">
            <h3>这个{title}能做什么</h3>
            <p>{intro}</p>
            {suggestions.length > 0 && (
              <>
                <div className="bacp-label">试试这些</div>
                <div className="bacp-chips">
                  {suggestions.map((s) => (
                    <button type="button" className="bacp-chip" key={s} onClick={() => void send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {turns.map((turn) => (
          <div
            className="bacp-msg"
            key={turn.id}
            data-role={turn.role}
            data-streaming={turn.streaming ?? false}
            data-error={Boolean(turn.error)}
          >
            <div className="bacp-who">{turn.role === "user" ? "我" : title}</div>
            {turn.steps && turn.steps.length > 0 && (
              <div className="bacp-steps">
                {turn.steps.map((s) => (
                  <div className="bacp-step" key={s.key} data-state={s.state}>
                    <span className="dot">●</span>
                    <span className="name">{s.name}</span>
                    <span className="detail">{s.detail}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="bacp-body">{turn.error ? turn.error : turn.text}</div>
            {turn.role === "assistant" && !turn.streaming && (
              <div className="bacp-actions">
                <button type="button" onClick={() => void navigator.clipboard.writeText(turn.error ?? turn.text)}>
                  复制
                </button>
                {turn.error && (
                  // 失败必须能一键再来，让用户对着红字干瞪眼是最不友好的
                  <button
                    type="button"
                    onClick={() => {
                      setTurns((prev) => prev.filter((t) => t.id !== turn.id))
                      void send(turn.source ?? "")
                    }}
                  >
                    重试
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="bacp-composer">
        <div className="bacp-box">
          <textarea
            ref={inputRef}
            id="input"
            rows={1}
            value={draft}
            placeholder="问点什么…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                void send(draft)
              }
            }}
          />
          <button type="button" className="bacp-send" id="send" disabled={busy} onClick={() => void send(draft)}>
            发送
          </button>
        </div>
        <p className="bacp-tip">Enter 发送，Shift + Enter 换行</p>
      </div>
    </section>
  )
}
