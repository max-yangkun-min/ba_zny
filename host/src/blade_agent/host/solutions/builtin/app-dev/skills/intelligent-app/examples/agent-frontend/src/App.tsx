// 模式二：浏览器直接连 Blade，智能体的对话界面用 SDK 的 ChatView。
//
// 本模板只写"聊天接线"。授权闭环、模型选择、页面上下文（attachApp）和完整的地址设置
// 都以 connect-blade-agent-frontend 为准，本目录不复制一份。
import type { AgentSession } from "@blade-hq/agent-client"
import { ChatView } from "@blade-hq/agent-react"
import { useMemo, useState } from "react"
import { baUrl, client, resetBaUrl, saveBaUrl } from "./blade"

type Order = { id: string; customer: string; amount: number; status: string }

// /api/version 是公开可读的，专门用来确认"这个地址是不是 Blade Agent"。
// 不做这一步的话，地址填错时用户只会看到"登录窗口已关闭"，完全指不到问题上。
async function assertIsBladeAgent(url: string) {
  let resp: Response
  try {
    resp = await fetch(`${url}/api/version`)
  } catch {
    throw new Error(`连不上 ${url}，检查地址和端口是否正确`)
  }
  if (!resp.ok) {
    throw new Error(
      `${url} 不是 Blade Agent 服务（/api/version 返回 ${resp.status}）。` +
        `别填成 Blade OS 的地址，那是另一套接口。`,
    )
  }
}

const ORDERS: Order[] = [
  { id: "SO-1024", customer: "海城食品", amount: 12800, status: "已发货" },
  { id: "SO-1025", customer: "云岭建材", amount: 4300, status: "待付款" },
  { id: "SO-1026", customer: "明和电子", amount: 20600, status: "退款中" },
]

export function App() {
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [session, setSession] = useState<AgentSession | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [connecting, setConnecting] = useState(false)
  const [urlDraft, setUrlDraft] = useState(baUrl)

  // 智能体 → 页面：action 是技能作者和页面开发者之间约定的暗号，SDK 不限制取值。
  // 必须用 useMemo 固定住这个对象：ChatView 的注册 effect 依赖它的引用，
  // 写成行内字面量的话父组件每次渲染都会把所有指令反注册再注册一遍。
  const commands = useMemo(
    () => ({
      "order.focus": (payload: unknown) => {
        const { orderId } = payload as { orderId: string }
        setSelectedId(orderId)
        document.querySelector(`#order-${orderId}`)?.scrollIntoView({ block: "center" })
      },
    }),
    [],
  )

  // 登录必须由用户点击触发，否则浏览器会拦掉授权弹窗。
  // 会话在这里显式创建，所以下面不给 ChatView 传 createOptions——传了会多出一个会话。
  async function connect() {
    if (!client) return setError("还没有配置 Blade Agent 服务地址")
    setConnecting(true)
    setError("")
    try {
      // 先确认这个地址真是 Blade Agent。填错端口（比如填成 Blade OS 或别的服务）时，
      // 授权弹窗会一开就关，SDK 只会说"登录窗口已关闭"，看不出是地址错了。
      await assertIsBladeAgent(baUrl)
      if (!client.hasToken()) await client.auth.login()
      const { session_id } = await client.sessions.createSession("订单助手")
      setSessionId(session_id)
    } catch (err) {
      // 连不上就把真实原因显示出来并留重试入口，不要退化成一个假的本地助手
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  // 页面 → 智能体：由用户点击触发，变成聊天输入框里的一个附件。
  // 不要在会话就绪时自动塞，用户没打算问的东西不该进上下文。
  async function askAboutSelected() {
    const visible = session
    const order = ORDERS.find((o) => o.id === selectedId)
    if (!visible || !order) return
    await visible.attach(`订单 ${order.id}`, order)
  }

  return (
    <div className="layout">
      <main className="workspace">
        <header>
          <span className="eyebrow">Agent · Frontend</span>
          <h1>业务区</h1>
        </header>
        <ul className="orders">
          {ORDERS.map((order) => (
            <li key={order.id}>
              <button
                type="button"
                id={`order-${order.id}`}
                className="order"
                aria-pressed={order.id === selectedId}
                onClick={() => setSelectedId(order.id)}
              >
                <span className="id">{order.id}</span>
                <span className="customer">{order.customer}</span>
                <span className="amount">¥{order.amount.toLocaleString()}</span>
                <span className="status">{order.status}</span>
              </button>
            </li>
          ))}
        </ul>
        <footer>
          <button type="button" className="ghost" onClick={askAboutSelected} disabled={!session || !selectedId}>
            把这一单加进对话
          </button>
        </footer>
      </main>

      {/* 聊天容器要有确定宽度，放进由内容撑开宽度的容器会塌缩 */}
      <aside className="assistant-pane">
        {sessionId ? (
          // onSessionReady 只保存实例，供上面的按钮使用
          <ChatView sessionId={sessionId} onSessionReady={setSession} commands={commands} />
        ) : (
          <div className="connect">
            <p className="lead">连接后就可以让助手看着这个页面回答问题。</p>
            {/* 服务地址始终可改：地址没配或配错时，用户得有地方能修 */}
            <label className="field">
              <span>Blade Agent 服务地址</span>
              <input
                value={urlDraft}
                onChange={(event) => setUrlDraft(event.target.value)}
                placeholder="http://主机:8020"
              />
            </label>
            <div className="row">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  try {
                    saveBaUrl(urlDraft)
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "服务地址无效")
                  }
                }}
              >
                保存地址
              </button>
              <button type="button" className="ghost" onClick={resetBaUrl}>
                恢复默认
              </button>
            </div>
            <div className="row">
              <button type="button" className="solid" onClick={connect} disabled={connecting || !client}>
                {connecting ? "连接中…" : "连接助手"}
              </button>
            </div>
            {!client && <p className="note">先填服务地址并保存，再点连接。</p>}
            {error && (
              <p role="alert" className="alert">
                {error}
              </p>
            )}
          </div>
        )}
      </aside>
    </div>
  )
}
