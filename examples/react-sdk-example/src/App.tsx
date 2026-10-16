import type { SessionInfo } from "@blade-hq/agent-client"
import { ChatView, useAgentSession, useBladeClient } from "@blade-hq/agent-react"
import { useState } from "react"

export function App() {
  const client = useBladeClient()
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [activeId, setActiveId] = useState<string | undefined>(undefined)

  const refreshSessions = async () => {
    try {
      setSessions(await client.sessions.listSessions())
    } catch {
    }
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-actions">
          <button type="button" onClick={() => setActiveId(undefined)}>
            新会话
          </button>
          <button type="button" onClick={() => void refreshSessions()}>
            刷新列表
          </button>
        </div>
        <ul className="session-list">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                className={s.id === activeId ? "active" : ""}
                onClick={() => setActiveId(s.id)}
              >
                {s.intent || s.id}
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <main className="chat">
        {activeId && <StatusBar sessionId={activeId} />}
        <ChatView
          key={activeId ?? "new"}
          sessionId={activeId}
          onSessionCreated={(id) => {
            setActiveId(id)
            void refreshSessions()
          }}
          placeholder="输入消息..."
        />
      </main>
    </div>
  )
}

function StatusBar({ sessionId }: { sessionId: string }) {
  const { state, error } = useAgentSession(sessionId)
  if (error) return <div className="status-bar">出错了：{error.message}</div>
  if (!state) return null
  return (
    <div className="status-bar">
      连接：{state.connection} · 状态：{state.status ?? "-"}
      {state.isStreaming && " · 智能体回复中…"}
    </div>
  )
}
