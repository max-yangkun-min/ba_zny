import "./App.css"

import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { ChatPanel } from "./components/ChatPanel"
import { ProcessPanel } from "./components/ProcessPanel"
import { ReportPanel } from "./components/ReportPanel"
import { TokenDialog } from "./components/TokenDialog"
import { TopBar } from "./components/TopBar"
import { Button } from "./components/ui/button"
import { STRIKE_SKILL_FILES, STRIKE_SKILL_NAME } from "./generated/strikeSkillPayload"
import { getEffectiveToken } from "./lib/token"

const queryClient = new QueryClient()

// 通过 Vite 代理同域访问 BA 后端
const BA_BASE_URL = import.meta.env.VITE_BA_BASE_URL || window.location.origin

const client = bootstrapBladeClient({
  baseUrl: BA_BASE_URL,
  // 鉴权令牌：界面配置的 localStorage 优先，回退到 .env；都为空时靠后端 cookie
  token: () => getEffectiveToken() || undefined,
})

const SESSION_PATH_RE = /^\/s\/([^/?#]+)\/?$/
let sessionBootstrapPromise: Promise<string> | null = null

function getSessionIdFromPath(): string | null {
  const match = window.location.pathname.match(SESSION_PATH_RE)
  return match ? decodeURIComponent(match[1]) : null
}

function writeSessionIdToPath(sessionId: string): void {
  const nextPath = `/s/${encodeURIComponent(sessionId)}${window.location.search}${window.location.hash}`
  window.history.replaceState(null, "", nextPath)
}

async function ensureStrikeSkill(sessionId: string): Promise<void> {
  const skills = await client.skills.listSessionSkills(sessionId)
  const hasStrikeSkill = skills.some((skill) => skill.skill_id === STRIKE_SKILL_NAME)
  if (hasStrikeSkill) {
    return
  }
  await client.skills.uploadSessionSkill(sessionId, {
    name: STRIKE_SKILL_NAME,
    files: STRIKE_SKILL_FILES,
  })
  await client.skills.listSessionSkills(sessionId)
}

async function bootstrapSessionOnce(): Promise<string> {
  if (sessionBootstrapPromise) {
    return sessionBootstrapPromise
  }

  sessionBootstrapPromise = (async () => {
    const existingSessionId = getSessionIdFromPath()
    if (existingSessionId) {
      await ensureStrikeSkill(existingSessionId)
      return existingSessionId
    }

    const res = await client.sessions.createSessionWithRequest({
      intent: "多轴反舰饱和打击态势推演",
    })
    writeSessionIdToPath(res.session_id)
    await ensureStrikeSkill(res.session_id)
    return res.session_id
  })()

  return sessionBootstrapPromise
}

function App() {
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [skillStatus, setSkillStatus] = useState("创建普通对话")
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function bootstrapSession() {
      try {
        setSkillStatus(getSessionIdFromPath() ? "读取历史会话" : "创建普通对话")
        const readySessionId = await bootstrapSessionOnce()
        if (cancelled) return
        setSessionId(readySessionId)
        setSkillStatus("推演技能就绪")
      } catch (err) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : "连接 Blade Agent 失败")
        setSkillStatus("连接失败")
      }
    }

    void bootstrapSession()
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <BladeClientProvider client={client}>
      <QueryClientProvider client={queryClient}>
        <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#eef1f5]">
          <TopBar
            sessionId={sessionId}
            skillStatus={skillStatus}
            onOpenTokenDialog={() => setTokenDialogOpen(true)}
          />
          <div className="flex flex-1 min-h-0 overflow-x-auto">
            <section className="flex flex-1 min-w-[300px] flex-col min-h-0 bg-[#fbfcfd]">
              {error ? (
                <div className="flex flex-1 items-center justify-center p-4">
                  <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                    <p className="font-medium">连接 Blade Agent 失败</p>
                    <p className="mt-1 text-xs text-red-500">{error}</p>
                    <p className="mt-2 text-xs text-red-400">
                      请确认 BA 后端已启动，且访问令牌有效。此应用会创建普通对话会话，并在会话内加载推演技能。
                    </p>
                    <Button className="mt-3" onClick={() => setTokenDialogOpen(true)}>
                      配置访问令牌
                    </Button>
                  </div>
                </div>
              ) : !sessionId ? (
                <div className="flex flex-1 items-center justify-center">
                  <span className="text-sm text-gray-400">正在创建会话...</span>
                </div>
              ) : (
                <ChatPanel sessionId={sessionId} />
              )}
            </section>
            <div className="w-[6px] shrink-0 cursor-col-resize bg-[#dde3ea] hover:bg-[#2563c9]" />
            <section className="flex flex-1 min-w-[360px] flex-col min-h-0 bg-[#eef1f5]">
              <ProcessPanel client={client} sessionId={sessionId} />
            </section>
            <div className="w-[6px] shrink-0 cursor-col-resize bg-[#dde3ea] hover:bg-[#2563c9]" />
            <section className="flex flex-1 min-w-[340px] flex-col min-h-0 bg-white">
              <ReportPanel client={client} sessionId={sessionId} />
            </section>
          </div>
        </div>
        <TokenDialog open={tokenDialogOpen} onOpenChange={setTokenDialogOpen} />
      </QueryClientProvider>
    </BladeClientProvider>
  )
}

export default App
