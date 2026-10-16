import { useRef, useState } from "react"
import { AssistantPane, type AssistantPaneHandle } from "./components/AssistantPane"
import { baUrl, client, resetBaUrl, saveBaUrl } from "./blade.tsx"
import { buildOrderSkill } from "./order-skill.tsx"
import { ORDERS } from "./orders.tsx"

const APP_URL = location.origin

export function App() {
  const pane = useRef<AssistantPaneHandle>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  return (
    <div className="layout">
      <main className="workspace">
        <div className="head">
          <span className="eyebrow">Agent · Frontend</span>
          <h1>业务区</h1>
        </div>
        <ul className="orders">
          {ORDERS.map((o) => (
            <li key={o.id}>
              <button
                id={`order-${o.id}`}
                className="order"
                aria-pressed={o.id === selectedId}
                onClick={() => {
                  setSelectedId(o.id)
                  setReady(pane.current?.ready ?? false)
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
        <footer>
          <button
            type="button"
            disabled={!selectedId || !ready}
            onClick={() => {
              const order = ORDERS.find((o) => o.id === selectedId)
              if (order) void pane.current?.attach(`订单 ${order.id}`, order)
            }}
          >
            把选中的这一单加进对话
          </button>
        </footer>
        <p className="biz-note">
          这块是应用自己的业务界面。选中一单再加进对话，助手就知道你在说哪一笔，不用你复述单号。
        </p>
      </main>

      <aside className="pane">
        <AssistantPane
          ref={pane}
          client={client}
          baseUrl={baUrl}
          onSaveBaseUrl={saveBaUrl}
          onResetBaseUrl={resetBaUrl}
          intent="订单助手"
          session={{ skills: [buildOrderSkill(APP_URL)] }}
          commands={{
            "order.focus": (payload: unknown) => {
              const { orderId } = payload as { orderId: string }
              setSelectedId(orderId)
              document.querySelector(`#order-${orderId}`)?.scrollIntoView({ block: "center" })
            },
          }}
        />
      </aside>
    </div>
  )
}
