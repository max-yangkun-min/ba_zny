// 示例只负责拼装：左边业务区是你自己的界面，右边直接用 AgentChatPanel 组件。
// 和模式一的差别只有两处：多了"重开一段对话"，以及历史归智能体的会话管（不用覆盖请求体）。
import { useRef, useState } from "react"
import { AgentChatPanel, type AgentChatPanelHandle } from "./components/AgentChatPanel"

const ORDERS = [
  { id: "SO-1024", customer: "海城食品", amount: 12800, status: "已发货" },
  { id: "SO-1025", customer: "云岭建材", amount: 4300, status: "待付款" },
  { id: "SO-1026", customer: "明和电子", amount: 20600, status: "退款中" },
]

export function App() {
  const panel = useRef<AgentChatPanelHandle>(null)
  const [selected, setSelected] = useState<string | null>(null)

  return (
    <div className="layout">
      <main className="workspace">
        <div className="head">
          <span className="eyebrow">Agent · Backend</span>
          <h1>业务区</h1>
        </div>
        <ul className="orders">
          {ORDERS.map((o) => (
            <li key={o.id}>
              <button
                id={`order-${o.id}`}
                className="order"
                aria-pressed={o.id === selected}
                onClick={() => {
                  setSelected(o.id)
                  panel.current?.prefill(
                    `订单 ${o.id}（${o.customer}，¥${o.amount}，${o.status}）帮我写一段跟进说明，存成 ${o.id}.txt`,
                  )
                }}
              >
                <span className="id">{o.id}</span>
                <span className="customer">{o.customer}</span>
                <span className="amount">¥{o.amount.toLocaleString()}</span>
                <span className="status">{o.status}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="biz-note">
          这块是应用自己的业务界面。点任意一单交给右边的助手去处理——它会真的去查、去算、去写文件，过程显示在对话里。
        </p>
      </main>

      <aside className="pane">
        <AgentChatPanel
          ref={panel}
          resettable
          intro="它是真的智能体：会读文件、跑命令、把结果写下来。干活过程会一条条显示在下面。"
          suggestions={[
            "把这三单的金额加总，算完写进 总额.txt",
            "看看工作区里现在有哪些文件",
            "建个 note.txt 写「订单助手已就绪」，再读回来给我看",
          ]}
          settingsHint="API 令牌到 blade-auth（本机 19000 端口）→ 个人中心 → 我的令牌 复制。令牌只保存在服务端，浏览器不直接连 Blade。"
          settingsFields={[
            { id: "baseUrl", label: "服务地址", placeholder: "http://主机:8020" },
            { id: "token", label: "API 令牌", type: "password" },
          ]}
        />
      </aside>
    </div>
  )
}
