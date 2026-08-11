// 单文件组件，copy 走就能用：模型助手的一整块面板。
//
// 聊天界面直接用官方 SDK 的组件（`@blade-hq/agent-react` 的 ChatView，纯 LLM 模式），
// 这里只负责应用自己的那部分——登录、密钥、选模型。所以不用维护第二套聊天 UI。
//
//   import { LlmAssistantPane } from "./LlmAssistantPane"
//
//   <LlmAssistantPane
//     intro="它能帮你把客户反馈分类、改写话术。"
//     settingsHint="推荐直接用 Blade 账号登录。"
//     settingsFields={[{ id: "baseUrl", label: "服务地址" }, { id: "apiKey", label: "密钥", type: "password" }]}
//     tools={[...]} onToolCall={...}
//   />
//
// 模型请求走 `/api/llm/*`：后端原样转发到模型服务、只补上密钥，所以密钥不进浏览器，
// 协议仍是标准的 OpenAI 接口。
import {
  ChatView,
  type ChatCompletionTool,
  type LlmChatHandle,
  type LlmToolCall,
} from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.full.css"
import { useCallback, useEffect, useImperativeHandle, useState, type Ref } from "react"

export interface LlmPaneField {
  /** 与后端 settings 的字段名一致 */
  id: string
  label: string
  /** password 的当前值只回掩码，组件从 `${id}Masked` 读 */
  type?: "text" | "password"
  placeholder?: string
  /** 填了就渲染成下拉：从这个接口取 { default, models:[{id,label}] }，取不到自动退回输入框 */
  optionsEndpoint?: string
}

export interface LlmAssistantPaneHandle {
  /** 把一段文字填进输入框（业务区点某一行时用） */
  prefill(text: string): void
}

export interface LlmAssistantPaneProps {
  title?: string
  /** 空状态里那句"这个助手能做什么"，用业务语言写 */
  intro: string
  /** 空状态给的可点建议，别让用户对着空输入框发呆 */
  suggestions?: string[]
  settingsHint: string
  settingsFields: LlmPaneField[]
  /** 系统提示词 */
  system?: string
  /** 让模型能查你自己系统的数据：声明在这里，执行在 onToolCall 里 */
  tools?: ChatCompletionTool[]
  onToolCall?: (call: LlmToolCall) => Promise<unknown>
  ref?: Ref<LlmAssistantPaneHandle>
}

interface SettingsResponse {
  configured?: boolean
  model?: string
  baseUrl?: string
  authMode?: "blade" | "custom"
  /** 后端配了 Blade 地址才有，有它才显示"用 Blade 账号登录" */
  bladeLogin?: { baseUrl: string }
  [key: string]: unknown
}

const API = {
  settings: "/api/settings",
  test: "/api/settings/test",
  bladeLogin: "/api/settings/blade-login",
  llm: "/api/llm",
}

/** 弹窗授权：浏览器只经手一次性 code，后端拿它换令牌，令牌不进前端。 */
async function loginWithBlade(baseUrl: string): Promise<string | null> {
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
    const watch = setInterval(() => {
      if (popup.closed) finish(new Error("登录窗口已关闭，未完成授权"))
    }, 500)
    function finish(err: Error | null, value?: string) {
      clearTimeout(timer)
      clearInterval(watch)
      window.removeEventListener("message", onMessage)
      if (err) reject(err)
      else resolve(value as string)
    }
    function onMessage(event: MessageEvent) {
      // 回调页在后端域名下，只信任来自它、且 state 匹配的消息
      if (event.origin !== expectedOrigin) return
      const data = event.data as { type?: string; state?: string; status?: string; code?: string; error?: string }
      if (data?.type !== "blade-agent:sdk-auth" || data.state !== state) return
      if (data.status === "denied") return finish(new Error("你拒绝了授权"))
      if (data.status !== "success" || !data.code) return finish(new Error(data.error || "授权失败"))
      finish(null, data.code)
    }
    window.addEventListener("message", onMessage)
  })

  const resp = await fetch(API.bladeLogin, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, state, clientOrigin }),
  })
  const data = (await resp.json()) as { ok?: boolean; error?: string; warning?: string }
  if (!resp.ok || !data.ok) throw new Error(data.error || `登录失败（${resp.status}）`)
  // warning 是"配了一半"（比如没取到默认模型），凭据已经存下了。这里不能当失败抛出去，
  // 否则调用方跳过回读，界面还停在旧状态，用户接着改一项就会被后端当成换地址驳回。
  return data.warning ?? null
}

export function LlmAssistantPane({
  title = "助手",
  intro,
  suggestions = [],
  settingsHint,
  settingsFields,
  system,
  tools,
  onToolCall,
  ref,
}: LlmAssistantPaneProps) {
  const [settings, setSettings] = useState<SettingsResponse | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [options, setOptions] = useState<Record<string, { id: string; label: string }[]>>({})
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null)
  const [chat, setChat] = useState<LlmChatHandle | null>(null)

  useImperativeHandle(ref, () => ({ prefill: (text) => chat?.insertText(text) }), [chat])

  const refresh = useCallback(async (): Promise<SettingsResponse> => {
    const data = (await fetch(API.settings).then((r) => r.json())) as SettingsResponse
    setSettings(data)
    if (!data.configured) setShowSettings(true)
    for (const field of settingsFields) {
      if (!field.optionsEndpoint) continue
      try {
        const catalog = await fetch(field.optionsEndpoint).then((r) => r.json())
        // 列表空了要把旧的清掉：从 Blade 切回"自己填"之后接口会返回空列表，
        // 留着旧目录的话这一项还是个下拉，用户根本没法填别家服务的模型名。
        setOptions((prev) => ({
          ...prev,
          [field.id]: Array.isArray(catalog?.models) ? catalog.models : [],
        }))
      } catch {
        // 取不到就退回输入框，不挡住用户
        setOptions((prev) => ({ ...prev, [field.id]: [] }))
      }
    }
    return data
  }, [settingsFields])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const save = async () => {
    // 后端要的是完整的一组配置，缺字段直接 400。用户只改一项时，其余的用当前值补齐，
    // 不能让他为了换个模型把地址重敲一遍（密钥留空表示不改，不在这里补）。
    const merged: Record<string, string> = {}
    for (const field of settingsFields) {
      if (field.type === "password") continue
      const current = settings?.[field.id]
      merged[field.id] = values[field.id] ?? (typeof current === "string" ? current : "")
    }
    const resp = await fetch(API.settings, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...merged, ...values }),
    })
    const data = await resp.json()
    if (!resp.ok) return setMessage({ text: data.error ?? "保存失败", error: true })
    setValues({})
    await refresh()
    setMessage({ text: "已保存" })
  }

  const test = async () => {
    const resp = await fetch(API.test, { method: "POST" })
    const data = await resp.json()
    setMessage({ text: data.ok ? "连接正常" : (data.error ?? "连接失败"), error: !data.ok })
  }

  const configured = settings?.configured === true
  const blade = settings?.bladeLogin

  return (
    <section className="lap">
      <style>{PANE_CSS}</style>
      <header className="lap-head">
        <h2>{title}</h2>
        <div className="lap-head-right">
          <span className="lap-pill" data-ok={configured}>
            {configured ? "已连接" : "未配置"}
          </span>
          <button type="button" className="lap-btn" onClick={() => setShowSettings((v) => !v)}>
            设置
          </button>
        </div>
      </header>

      {showSettings && (
        <div className="lap-settings">
          <p className="lap-hint">{settingsHint}</p>
          {blade && (
            <div className="lap-login">
              <button
                type="button"
                className="lap-btn lap-btn-primary"
                onClick={async () => {
                  setMessage(null)
                  try {
                    const warning = await loginWithBlade(blade.baseUrl)
                    const next = await refresh()
                    setMessage(
                      warning
                        ? { text: warning, error: true }
                        : { text: `已用 Blade 账号配好：${next.baseUrl ?? ""} · ${next.model ?? ""}` },
                    )
                  } catch (err) {
                    setMessage({ text: (err as Error).message, error: true })
                  }
                }}
              >
                用 Blade 账号登录
              </button>
              <span className="lap-note">
                {settings?.authMode === "blade" ? "当前用的就是登录拿到的凭据" : "推荐：不用自己找密钥"}
              </span>
            </div>
          )}
          {blade && <div className="lap-or">或者自己填</div>}
          {settingsFields.map((field) => (
            <label className="lap-field" key={field.id}>
              <span>{field.label}</span>
              {options[field.id]?.length ? (
                <select
                  id={field.id}
                  value={values[field.id] ?? settings?.[field.id] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [field.id]: e.target.value }))}
                >
                  {options[field.id].map((o) => (
                    <option value={o.id} key={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={field.id}
                  type={field.type ?? "text"}
                  value={values[field.id] ?? ""}
                  placeholder={
                    field.type === "password"
                      ? ((settings?.[`${field.id}Masked`] as string) ?? "尚未配置")
                      : ((settings?.[field.id] as string) ?? field.placeholder ?? "")
                  }
                  onChange={(e) => setValues((v) => ({ ...v, [field.id]: e.target.value }))}
                />
              )}
            </label>
          ))}
          <div className="lap-row">
            <button type="button" className="lap-btn" onClick={() => void save()}>
              保存
            </button>
            <button type="button" className="lap-btn" onClick={() => void test()}>
              测试连接
            </button>
          </div>
          {message && (
            <div className="lap-out" data-error={message.error ?? false}>
              {message.text}
            </div>
          )}
        </div>
      )}

      <div className="lap-chat">
        {configured ? (
          <ChatView
            mode="llm"
            onLlmReady={setChat}
            placeholder="问点什么…"
            llm={{
              // 后端只补密钥再转发，协议还是标准 OpenAI，所以密钥不进浏览器
              baseURL: API.llm,
              // 模型来自设置，不写死
              model: settings?.model ?? "",
              system,
              tools,
              onToolCall,
            }}
            slots={{
              emptyState: (
                <div className="lap-welcome">
                  <h3>这个{title}能做什么</h3>
                  <p>{intro}</p>
                  {suggestions.length > 0 && (
                    <ul>
                      {suggestions.map((s) => (
                        <li key={s}>
                          <button type="button" onClick={() => chat?.insertText(s)}>
                            {s}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ),
            }}
          />
        ) : (
          <div className="lap-welcome">
            <h3>先配一下模型服务</h3>
            <p>{settingsHint}</p>
          </div>
        )}
      </div>
    </section>
  )
}

const PANE_CSS = `
.lap { display: flex; flex-direction: column; height: 100%; min-height: 0; background: #fff;
  font: 14px/1.6 system-ui, -apple-system, "PingFang SC", sans-serif; color: #172033; }
.lap-head { display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid #eef1f6; }
.lap-head h2 { margin: 0; font-size: 16px; font-weight: 650; }
.lap-head-right { display: flex; align-items: center; gap: 8px; }
.lap-pill { padding: 3px 10px; border-radius: 999px; font-size: 12px; background: #f1f3f7; color: #667085; }
.lap-pill[data-ok="true"] { background: #e8f6ee; color: #1a7f43; }
.lap-btn { padding: 5px 12px; border: 1px solid #dce3ef; border-radius: 8px; background: #fff;
  font: inherit; font-size: 13px; color: #172033; cursor: pointer; }
.lap-btn:hover { background: #f7f9fc; }
.lap-btn-primary { border-color: #4f46e5; background: #4f46e5; color: #fff; }
.lap-settings { padding: 14px 18px; border-bottom: 1px solid #eef1f6; background: #fbfcfe; }
.lap-hint { margin: 0 0 10px; color: #667085; font-size: 13px; }
.lap-login { display: flex; align-items: center; gap: 10px; }
.lap-note { color: #667085; font-size: 12px; }
.lap-or { margin: 12px 0 8px; color: #98a2b3; font-size: 12px; }
.lap-field { display: block; margin-bottom: 10px; }
.lap-field span { display: block; margin-bottom: 4px; color: #667085; font-size: 12px; }
.lap-field input, .lap-field select { width: 100%; padding: 7px 10px; border: 1px solid #dce3ef;
  border-radius: 8px; font: inherit; font-size: 13px; background: #fff; }
.lap-row { display: flex; gap: 8px; margin-top: 12px; }
.lap-out { margin-top: 10px; font-size: 12px; color: #1a7f43; overflow-wrap: anywhere; }
.lap-out[data-error="true"] { color: #667085; }
.lap-chat { flex: 1; min-height: 0; display: flex; }
.lap-welcome { margin: auto; padding: 24px; max-width: 420px; color: #667085; }
.lap-welcome h3 { margin: 0 0 8px; color: #172033; font-size: 15px; }
.lap-welcome p { margin: 0 0 14px; }
.lap-welcome ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
.lap-welcome button { width: 100%; padding: 9px 12px; text-align: left; border: 1px solid #e6ebf3;
  border-radius: 10px; background: #fff; font: inherit; font-size: 13px; color: #172033; cursor: pointer; }
.lap-welcome button:hover { background: #f7f9fc; }
`
