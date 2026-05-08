import { sessionsApi, useSessionStore } from "@agent/core"
import { createVibeCodingSession } from "@agent/core/api/vibe-coding"
import { useEffect, useRef, useState } from "react"
import { Redirect } from "wouter"

type LauncherKind = "skill-editor" | "vibe-coding"

type LauncherPageProps = {
  kind: LauncherKind
}

type LauncherState =
  | { status: "loading" }
  | { status: "ready"; path: string }
  | { status: "error"; message: string }

export function LauncherPage({ kind }: LauncherPageProps) {
  const startedRef = useRef(false)
  const [state, setState] = useState<LauncherState>({ status: "loading" })

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    const launch = async () => {
      try {
        const nextPath = kind === "skill-editor" ? await createSkillEditorSession() : await createVibeSession()
        setState({ status: "ready", path: nextPath })
      } catch (error) {
        console.error("[launcher] failed to create session", error)
        setState({
          status: "error",
          message: kind === "skill-editor" ? "创建 Skill 会话失败" : "创建 Vibe coding 会话失败",
        })
      }
    }

    void launch()
  }, [kind])

  if (state.status === "ready") {
    return <Redirect to={state.path} />
  }

  if (state.status === "error") {
    return <LauncherMessage title={state.message} description="请稍后重试，或回到会话首页重新创建。" />
  }

  const title = kind === "skill-editor" ? "正在准备 Skill 创建工作台..." : "正在准备 Vibe coding 工作台..."
  return <LauncherMessage title={title} description="系统正在创建新的会话。" />
}

async function createSkillEditorSession() {
  const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
    intent: "技能编辑",
    solution_id: "skill_editor",
  })
  const now = new Date().toISOString()
  useSessionStore.getState().registerCreatedSession({
    id: sessionId,
    intent: "技能编辑",
    status: "created",
    created_at: now,
    updated_at: now,
    solution_id: "skill_editor",
  })
  return `/sol/skill_editor/sess/${encodeURIComponent(sessionId)}`
}

async function createVibeSession() {
  const intent = "Vibe coding"
  const result = await createVibeCodingSession({
    name: intent,
    coding_template: "basic-app",
  })
  const now = new Date().toISOString()
  useSessionStore.getState().registerCreatedSession({
    id: result.session_id,
    intent,
    status: "created",
    created_at: now,
    updated_at: now,
    template_id: "vibe_coding",
  })
  return `/chat/${encodeURIComponent(result.session_id)}`
}

function LauncherMessage({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-[hsl(var(--foreground))]">
      <div className="w-full max-w-sm rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 text-center shadow-sm">
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
        <a
          href="/chat"
          className="mt-4 inline-flex rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          返回会话首页
        </a>
      </div>
    </div>
  )
}
