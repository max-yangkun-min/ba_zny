// 示例只负责拼装：左边业务区是你自己的界面，右边直接用官方 SDK 的聊天组件。
import { useRef, useState } from "react"
import { LlmAssistantPane, type LlmAssistantPaneHandle } from "./components/LlmAssistantPane"

const ORDERS = [
  { id: "SO-1024", customer: "海城食品", amount: 12800, status: "已发货" },
  { id: "SO-1025", customer: "云岭建材", amount: 4300, status: "待付款" },
  { id: "SO-1026", customer: "明和电子", amount: 20600, status: "退款中" },
]

export function App() {
  const panel = useRef<LlmAssistantPaneHandle>(null)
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
        <LlmAssistantPane
          ref={panel}
          intro="它直接问模型，适合分类、改写、总结这类一问一答的事。查订单时它会调用本系统的接口，查到什么就说什么。"
          suggestions={[
            "李航一共下了多少钱的订单？",
            "帮我把「东西迟迟不到，我要退款」这条反馈分个类",
            "把「货已发出请耐心等待」改写成更礼貌的客户回复",
          ]}
          system="你是订单业务助手，用简体中文回答，尽量简短直接。订单相关的问题必须调 query_orders 查真实数据，不要凭印象回答。"
          settingsHint="推荐直接用 Blade 账号登录，密钥自动配好。要接别家模型服务再自己填；两种方式下密钥都只保存在服务端，不会回传到浏览器。"
          settingsFields={[
            { id: "baseUrl", label: "服务地址", placeholder: "http://内网地址/v1" },
            { id: "apiKey", label: "密钥", type: "password" },
            // 登录之后这一项会变成下拉，列出平台上能用的模型
            { id: "model", label: "模型", placeholder: "模型名称", optionsEndpoint: "/api/settings/models" },
          ]}
          // 让模型能查你自己系统的数据：声明放这里，执行也在这里（走 OpenAI 标准的
          // 多轮流程）。浏览器直接调应用自己的同源接口，业务数据不必绕一圈。
          tools={[
            {
              type: "function",
              function: {
                name: "query_orders",
                description: "查询本系统的订单。可按状态、负责人、金额下限筛选，返回条数、合计金额和明细。",
                parameters: {
                  type: "object",
                  properties: {
                    status: { type: "string", description: "已发货 / 待付款 / 退款中 / 已完成" },
                    owner: { type: "string", description: "负责人姓名" },
                    minAmount: { type: "number", description: "金额下限，含等于" },
                  },
                },
              },
            },
          ]}
          onToolCall={async ({ name, arguments: args }) => {
            if (name !== "query_orders") throw new Error(`没有这个函数：${name}`)
            // 参数是模型生成的，用之前先解析好再拼查询串
            const filter = JSON.parse(args || "{}") as {
              status?: string
              owner?: string
              minAmount?: number
            }
            const query = new URLSearchParams()
            if (filter.status) query.set("status", filter.status)
            if (filter.owner) query.set("owner", filter.owner)
            if (filter.minAmount !== undefined) query.set("minAmount", String(filter.minAmount))
            const resp = await fetch(`/api/orders?${query}`)
            if (!resp.ok) throw new Error(`订单接口返回 ${resp.status}`)
            return resp.json()
          }}
        />
      </aside>
    </div>
  )
}
