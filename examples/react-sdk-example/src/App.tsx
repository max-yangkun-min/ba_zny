import type { SessionInfo } from "@blade-hq/agent-client"
import { ChatView, useAgentSession, useBladeClient } from "@blade-hq/agent-react"
import { useState } from "react"

/**
 * 最小示例：左侧会话列表（自己用 REST 拉取），右侧开箱即用的 ChatView。
 *
 * - 会话列表：client.sessions.listSessions() + useState，SDK 不管列表状态
 * - 聊天区：ChatView 全托管（消息渲染、输入框、登录引导、连接状态）
 * - StatusBar：演示 useAgentSession——自建 UI 时读取会话状态快照的入口
 */
export function App() {
  const client = useBladeClient()
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  // undefined = 让 ChatView 自动新建会话
  const [activeId, setActiveId] = useState<string | undefined>(undefined)

  const refreshSessions = async () => {
    try {
      setSessions(await client.sessions.listSessions())
    } catch {
      // 未登录时会 401：先在右侧聊天区完成登录，再点"刷新列表"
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
          // activeId 变化时重挂载切换会话；同一会话的实例由 SDK 缓存复用
          key={activeId ?? "new"}
          sessionId={activeId}
          onSessionCreated={(id) => {
            // 自动创建的会话 id 交还给我们持有，选中它并刷新侧栏
            setActiveId(id)
            void refreshSessions()
          }}
          placeholder="输入消息..."
        />
      </main>
    </div>
  )
}

/** 用 useAgentSession 读取会话状态快照（自建 UI 的入口示范）。 */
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
