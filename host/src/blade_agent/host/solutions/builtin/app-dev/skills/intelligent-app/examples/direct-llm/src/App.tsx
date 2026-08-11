// 示例只负责拼装：左边业务区是你自己的界面，右边直接用 AgentChatPanel 组件。
import { useRef, useState } from "react"
import { AgentChatPanel, type AgentChatPanelHandle, type ChatMessage } from "./components/AgentChatPanel"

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
          <span className="eyebrow">Direct LLM</span>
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
                  // 点一单就把它带进输入框，用户不用自己敲单号
                  panel.current?.prefill(`订单 ${o.id}（${o.customer}，¥${o.amount}，${o.status}）现在该怎么处理？`)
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
        <p className="biz-note">这块是应用自己的业务界面。点任意一单可以直接问右边的助手。</p>
      </main>

      <aside className="pane">
        <AgentChatPanel
          ref={panel}
          intro="它直接问模型，适合分类、改写、总结这类一问一答的事。它看不到系统里的数据，也不会替你去操作。"
          suggestions={[
            "这三单里哪些需要今天跟进？说说理由",
            "帮我把「东西迟迟不到，我要退款」这条反馈分个类",
            "把「货已发出请耐心等待」改写成更礼貌的客户回复",
          ]}
          settingsHint="推荐直接用 Blade 账号登录，密钥自动配好。要接别家模型服务再自己填；两种方式下密钥都只保存在服务端，不会回传到浏览器。"
          settingsFields={[
            { id: "baseUrl", label: "服务地址", placeholder: "http://内网地址/v1" },
            { id: "apiKey", label: "密钥", type: "password" },
            // 登录之后这一项会变成下拉，列出平台上能用的模型
            { id: "model", label: "模型", placeholder: "模型名称", optionsEndpoint: "/api/settings/models" },
          ]}
          // 这一模式的历史归应用自己拼，所以要覆盖请求体
          buildChatBody={(_text: string, history: ChatMessage[]) => ({ messages: history })}
        />
      </aside>
    </div>
  )
}
