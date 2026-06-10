import { CenterPanel } from "@/components/layout/CenterPanel"
import { sessionsApi, useSessionStore } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Code2,
  GitBranch,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Server,
  X,
} from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { useLocation, useRoute } from "wouter"

// ── Types & API ────────────────────────────────────────────────────────────

const API = "/api/factory-v2"

interface FactoryV2Project {
  id: number
  name: string
  description: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
}

interface FactoryV2Session {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

async function fetchProject(id: string): Promise<FactoryV2Project> {
  const resp = await fetch(`${API}/projects/${id}`)
  if (!resp.ok) throw new Error("Failed to load project")
  return resp.json()
}

async function fetchProjectSessions(projectId: string): Promise<FactoryV2Session[]> {
  const resp = await fetch(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

async function registerSession(
  projectId: string,
  payload: { session_id: string; session_type: string; label: string; solution_id: string; biz_role_id: string },
): Promise<FactoryV2Session> {
  const resp = await fetch(`${API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to register session")
  return resp.json()
}

// ── Session type config ────────────────────────────────────────────────────

interface SessionTypeConfig {
  key: string
  label: string
  solution_id: string
  biz_role_id: string
  intent: string
}

const SESSION_TYPES: SessionTypeConfig[] = [
  {
    key: "requirements",
    label: "需求讨论",
    solution_id: "software_factory",
    biz_role_id: "sf_prd",
    intent: "需求讨论",
  },
  {
    key: "ui_design",
    label: "UI 设计",
    solution_id: "software_factory",
    biz_role_id: "sf_ui_design",
    intent: "UI 设计",
  },
  {
    key: "coding",
    label: "代码开发",
    solution_id: "vibe-coding-v2",
    biz_role_id: "",
    intent: "代码开发",
  },
]

const SESSION_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  SESSION_TYPES.map((t) => [t.key, t.label]),
)

// ── Tab definitions ────────────────────────────────────────────────────────

type TabKey = "chat" | "board" | "code" | "git" | "service"

const TABS: { key: TabKey; label: string; icon: typeof MessageSquare }[] = [
  { key: "chat", label: "对话", icon: MessageSquare },
  { key: "board", label: "看板", icon: LayoutGrid },
  { key: "code", label: "代码", icon: Code2 },
  { key: "git", label: "Git", icon: GitBranch },
  { key: "service", label: "服务", icon: Server },
]

// ── Main component ─────────────────────────────────────────────────────────

export function FactoryV2ProjectPage() {
  const [, params] = useRoute("/factory-v2/:projectId")
  const [, navigate] = useLocation()
  const projectId = params?.projectId ?? ""
  const [activeTab, setActiveTab] = useState<TabKey>("chat")

  const projectQuery = useQuery({
    queryKey: ["factory-v2", "project", projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
  })

  const project = projectQuery.data

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {/* Context bar */}
      <div className="flex items-center justify-between gap-4 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-1.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            className="shrink-0 rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            onClick={() => navigate("/factory-v2")}
            title="返回项目列表"
          >
            <ArrowLeft size={14} />
          </button>
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-[hsl(var(--primary))] text-xs font-extrabold text-[hsl(var(--primary-foreground))]">
            {project ? project.name.charAt(0).toUpperCase() : "?"}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-bold">
              {project?.name ?? "加载中..."}
            </h2>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2 py-0.5 text-xs font-semibold text-[hsl(var(--primary))]">
            本地目录
          </span>
        </div>
      </div>

      {/* Tab nav */}
      <nav className="flex items-center gap-1.5 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-1.5">
        {TABS.map((tab) => {
          const Icon = tab.icon
          const isActive = activeTab === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              className={`flex min-h-[30px] items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-xs font-bold transition-all ${
                isActive
                  ? "border-[hsl(var(--primary))]/30 bg-[hsl(var(--background))] text-[hsl(var(--primary))] shadow-sm"
                  : "border-transparent bg-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
              onClick={() => setActiveTab(tab.key)}
            >
              <Icon size={15} />
              {tab.label}
            </button>
          )
        })}
      </nav>

      {/* Tab content */}
      <div className="min-h-0 flex-1 overflow-hidden bg-[hsl(var(--muted))]/50 p-3">
        {activeTab === "chat" ? <ChatPanel projectId={projectId} /> : null}
        {activeTab === "board" ? <BoardPanel /> : null}
        {activeTab === "code" ? <CodePanel /> : null}
        {activeTab === "git" ? <GitPanel /> : null}
        {activeTab === "service" ? <ServicePanel /> : null}
      </div>
    </div>
  )
}

// ── Chat Panel ─────────────────────────────────────────────────────────────

function ChatPanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient()
  const registerCreatedSession = useSessionStore((s) => s.registerCreatedSession)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [showTypeMenu, setShowTypeMenu] = useState(false)
  const [creatingType, setCreatingType] = useState<string | null>(null)

  const sessionsQuery = useQuery({
    queryKey: ["factory-v2", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })

  const sessions = sessionsQuery.data ?? []
  const activeSession = sessions.find((s) => s.session_id === activeSessionId) ?? sessions[0] ?? null
  // Read session intents from session store (auto-generated titles)
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const getSessionTitle = useCallback(
    (factorySession: FactoryV2Session) => {
      const storeSession = allStoreSessions.find((s) => s.id === factorySession.session_id)
      const intent = storeSession?.intent
      const typeLabel = SESSION_TYPE_LABELS[factorySession.session_type] ?? factorySession.session_type
      // intent 等于创建时的默认值（和 typeLabel 相同）时视为未自动生成，用 fallback
      if (intent && intent !== typeLabel) return intent
      return factorySession.label || typeLabel
    },
    [allStoreSessions],
  )

  const createSession = useCallback(
    async (typeConfig: SessionTypeConfig) => {
      setCreatingType(typeConfig.key)
      setShowTypeMenu(false)
      try {
        const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
          intent: typeConfig.intent,
          solution_id: typeConfig.solution_id,
          biz_role_id: typeConfig.biz_role_id || null,
        })
        const now = new Date().toISOString()
        registerCreatedSession({
          id: sessionId,
          intent: typeConfig.intent,
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: typeConfig.solution_id,
          biz_role_id: typeConfig.biz_role_id || null,
        })
        await registerSession(projectId, {
          session_id: sessionId,
          session_type: typeConfig.key,
          label: typeConfig.label,
          solution_id: typeConfig.solution_id,
          biz_role_id: typeConfig.biz_role_id,
        })
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "sessions", projectId] })
        setActiveSessionId(sessionId)
      } finally {
        setCreatingType(null)
      }
    },
    [projectId, queryClient, registerCreatedSession],
  )

  const openSession = useCallback(
    (session: FactoryV2Session) => {
      const url = `/sol/${session.solution_id}/sess/${session.session_id}`
      window.open(url, "_blank", "noopener,noreferrer")
    },
    [],
  )

  return (
    <div className="grid h-full grid-cols-[260px_1fr] gap-3">
      {/* Session list */}
      <aside className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50">
        <div className="relative flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-3">
          <h3 className="text-[13px] font-extrabold">项目对话</h3>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-lg border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-sm font-extrabold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
            title="新建对话"
            onClick={() => setShowTypeMenu((v) => !v)}
          >
            {creatingType ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
          </button>
          {/* Type menu */}
          {showTypeMenu ? (
            <div className="absolute right-2 top-full z-10 mt-1 w-44 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-lg">
              {SESSION_TYPES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-[hsl(var(--muted))]"
                  onClick={() => void createSession(t)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {sessionsQuery.isLoading ? (
          <p className="px-3.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">加载中...</p>
        ) : sessions.length === 0 ? (
          <p className="px-3.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
            还没有对话，点击 + 创建
          </p>
        ) : (
          sessions.map((session) => {
            const isActive = session.session_id === (activeSession?.session_id ?? null)
            const typeLabel = SESSION_TYPE_LABELS[session.session_type] ?? session.session_type
            const title = getSessionTitle(session)
            return (
              <button
                key={session.session_id}
                type="button"
                className={`w-full border-b border-[hsl(var(--border))] px-3.5 py-3 text-left ${
                  isActive ? "bg-[hsl(var(--primary))]/10" : "bg-transparent hover:bg-[hsl(var(--muted))]"
                }`}
                onClick={() => setActiveSessionId(session.session_id)}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong className="block truncate text-[13px] font-bold">
                    {title}
                  </strong>
                  <span className="shrink-0 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                    {typeLabel}
                  </span>
                </div>
                <span className="mt-0.5 block text-xs text-[hsl(var(--muted-foreground))]">
                  {new Date(session.created_at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </span>
              </button>
            )
          })
        )}
      </aside>

      {/* Session preview */}
      {activeSession ? (
        <SessionPreview session={activeSession} title={getSessionTitle(activeSession)} onOpenFull={() => openSession(activeSession)} />
      ) : (
        <div className="grid min-w-0 place-items-center overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8 text-sm text-[hsl(var(--muted-foreground))]">
          选择或创建一个对话
        </div>
      )}
    </div>
  )
}

// ── Session Preview (reuses CenterPanel / WorkspaceFilesPanel / AccessUrlPanel) ──

function SessionPreview({
  session,
  title,
  onOpenFull,
}: {
  session: FactoryV2Session
  title: string
  onOpenFull: () => void
}) {
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const patchSession = useSessionStore((s) => s.patchSession)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessionId = session.session_id

  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")

  useEffect(() => {
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [sessionId, activeSessionId, setActiveSession])

  const ready = activeSessionId === sessionId

  const startEdit = useCallback(() => {
    setEditValue(title)
    setEditing(true)
  }, [title])

  const saveEdit = useCallback(async () => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== title) {
      await sessionsApi.updateSession(sessionId, { intent: trimmed })
      patchSession(sessionId, { intent: trimmed })
    }
    setEditing(false)
  }, [editValue, title, sessionId, patchSession])

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
        {editing ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <input
              className="min-w-0 flex-1 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-0.5 text-xs outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveEdit()
                if (e.key === "Escape") setEditing(false)
              }}
              // biome-ignore lint/a11y/noAutofocus: inline edit needs focus
              autoFocus
            />
            <button
              type="button"
              className="grid h-6 w-6 place-items-center rounded text-emerald-600 hover:bg-[hsl(var(--muted))]"
              onClick={() => void saveEdit()}
            >
              <Check size={13} />
            </button>
            <button
              type="button"
              className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
              onClick={() => setEditing(false)}
            >
              <X size={13} />
            </button>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-bold">{title}</span>
            <button
              type="button"
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              onClick={startEdit}
              title="编辑标题"
            >
              <Pencil size={11} />
            </button>
          </div>
        )}
        <button
          type="button"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          onClick={onOpenFull}
          title="在新窗口打开"
          aria-label="在新窗口打开"
        >
          <ArrowUpRight size={14} />
        </button>
      </div>

      {/* Chat — override max-w-3xl in MessageList to use full width */}
      <div className="min-h-0 flex-1 overflow-hidden [&_.mx-auto.max-w-3xl]:max-w-6xl">
        {!ready ? (
          <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        ) : (
          <CenterPanel />
        )}
      </div>
    </div>
  )
}

// ── Board Panel ────────────────────────────────────────────────────────────

const BOARD_COLUMNS = [
  {
    title: "待处理",
    chipClass: "",
    tasks: [
      { title: "合同状态枚举", desc: "补齐 active、expired、draft、archived。", tag: "架构师", tagClass: "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-400", avatar: "架", avatarClass: "bg-violet-600 text-white" },
      { title: "筛选器交互", desc: "在客户列表顶部加入状态筛选。", tag: "前端", tagClass: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]", avatar: "前", avatarClass: "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]" },
    ],
  },
  {
    title: "进行中",
    chipClass: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]",
    tasks: [
      { title: "列表查询改造", desc: "状态筛选同步 URL query 与 API 参数。", tag: "后端", tagClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", avatar: "后", avatarClass: "bg-emerald-600 text-white" },
      { title: "逾期项目标记", desc: "按 dueDate 和合同状态计算风险态。", tag: "前端", tagClass: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]", avatar: "前", avatarClass: "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]" },
    ],
  },
  {
    title: "待验证",
    chipClass: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400",
    tasks: [
      { title: "回归测试", desc: "客户列表、合同详情、权限视图。", tag: "测试", tagClass: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400", avatar: "测", avatarClass: "bg-amber-500 text-white" },
    ],
  },
  {
    title: "完成",
    chipClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    tasks: [
      { title: "项目索引", desc: "已完成本地目录与 repo 关联。", tag: "系统", tagClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", avatar: "OK", avatarClass: "bg-emerald-600 text-white" },
    ],
  },
]

function BoardPanel() {
  return (
    <div className="grid min-h-[max(560px,calc(100vh-180px))] grid-cols-4 gap-3">
      {BOARD_COLUMNS.map((col) => (
        <div key={col.title} className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50">
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-3">
            <strong className="text-[13px]">{col.title}</strong>
            <span
              className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${col.chipClass || "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]"}`}
            >
              {col.tasks.length}
            </span>
          </div>
          <div className="grid gap-2.5 p-2.5">
            {col.tasks.map((task) => (
              <article
                key={task.title}
                className="grid gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
              >
                <strong className="text-[13px]">{task.title}</strong>
                <p className="text-xs text-[hsl(var(--muted-foreground))]">{task.desc}</p>
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${task.tagClass}`}
                  >
                    {task.tag}
                  </span>
                  <span
                    className={`grid h-6 w-6 place-items-center rounded-full text-[11px] font-extrabold ${task.avatarClass}`}
                  >
                    {task.avatar}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// ── Code Panel ─────────────────────────────────────────────────────────────

const FILE_TREE = [
  { name: "src/", active: false },
  { name: "src/pages/customers.tsx", active: true },
  { name: "src/lib/contracts.ts", active: false },
  { name: "src/components/filter-bar.tsx", active: false },
  { name: "supabase/migrations/", active: false },
  { name: "package.json", active: false },
  { name: "README.md", active: false },
]

function CodePanel() {
  return (
    <div className="grid min-h-[max(560px,calc(100vh-180px))] grid-cols-[220px_1fr_260px] gap-3">
      {/* File tree */}
      <aside className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          文件
        </h3>
        <div className="grid gap-1.5 bg-[hsl(var(--muted))]/50 p-2.5">
          {FILE_TREE.map((f) => (
            <div
              key={f.name}
              className={`truncate rounded-md px-2 py-1.5 font-mono text-xs ${
                f.active
                  ? "bg-[hsl(var(--primary))]/10 font-bold text-[hsl(var(--primary))]"
                  : "text-[hsl(var(--foreground))]"
              }`}
            >
              {f.name}
            </div>
          ))}
        </div>
      </aside>

      {/* Editor */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-3 font-mono text-xs text-[hsl(var(--muted-foreground))]">
          <span>customers.tsx</span>
          <span>OpenCode applying patch</span>
        </div>
        <pre className="min-h-[512px] overflow-auto bg-[#101827] p-4 font-mono text-[13px] leading-[1.7] text-blue-100">
          <code>
            <span className="text-blue-300">const</span> contractStates = [{"\n"}
            {"  "}<span className="text-green-300">"全部"</span>,{"\n"}
            {"  "}<span className="text-green-300">"履约中"</span>,{"\n"}
            {"  "}<span className="text-green-300">"即将到期"</span>,{"\n"}
            {"  "}<span className="text-green-300">"已逾期"</span>{"\n"}
            ];{"\n\n"}
            <span className="text-blue-300">function</span>{" "}
            <span className="text-yellow-300">CustomerList</span>() {"{"}{"\n"}
            {"  "}<span className="text-blue-300">const</span> [state, setState] = useQueryState(
            <span className="text-green-300">"contract_state"</span>);{"\n\n"}
            {"  "}<span className="text-blue-300">return</span> ({"\n"}
            {"    "}&lt;DataTable{"\n"}
            {"      "}rows={"{"}customers{"}"}{"\n"}
            {"      "}filters={"{"}contractStates{"}"}{"\n"}
            {"      "}highlight={"{"}{String("(row) => row.contractRisk === ")}<span className="text-green-300">"overdue"</span>{"}"}{"\n"}
            {"    "}/&gt;{"\n"}
            {"  "});{"\n"}
            {"}"}
          </code>
        </pre>
      </div>

      {/* Preview */}
      <aside className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          预览
        </h3>
        <div className="grid gap-3 bg-[hsl(var(--muted))]/50 p-3.5 [align-content:start]">
          <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            <div className="flex items-center gap-1.5 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-2">
              <span className="h-2 w-2 rounded-full bg-[hsl(var(--muted-foreground))]/40" />
              <span className="h-2 w-2 rounded-full bg-[hsl(var(--muted-foreground))]/40" />
              <span className="h-2 w-2 rounded-full bg-[hsl(var(--muted-foreground))]/40" />
              <span className="ml-1 flex-1 truncate rounded bg-[hsl(var(--background))] px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                localhost:4173/customers
              </span>
            </div>
            <div className="grid gap-2.5 p-3.5">
              <div className="h-7 rounded-md bg-[hsl(var(--foreground))]" />
              <div className="grid grid-cols-2 gap-2">
                <div className="min-h-[62px] rounded-md border border-[hsl(var(--primary))]/20 bg-[hsl(var(--primary))]/10" />
                <div className="min-h-[62px] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50" />
                <div className="min-h-[62px] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50" />
                <div className="min-h-[62px] rounded-md border border-[hsl(var(--primary))]/20 bg-[hsl(var(--primary))]/10" />
              </div>
            </div>
          </div>
          <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-center text-xs font-semibold text-emerald-700 dark:text-emerald-400">
            热更新已生效
          </span>
          <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-center text-xs font-semibold text-[hsl(var(--primary))]">
            LSP 无错误
          </span>
        </div>
      </aside>
    </div>
  )
}

// ── Git Panel ──────────────────────────────────────────────────────────────

function GitPanel() {
  return (
    <div className="grid min-h-[max(560px,calc(100vh-180px))] grid-cols-[1fr_300px] gap-3">
      {/* Changes */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          变更集
        </h3>
        <div className="grid gap-3 bg-[hsl(var(--muted))]/50 p-3.5 [align-content:start]">
          <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <strong className="font-mono text-[13px]">
              feature/customer-contract-filter
            </strong>
            <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
              Gitea remote ready
            </span>
          </div>

          <div className="grid gap-2">
            {[
              { badge: "M", badgeClass: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]", file: "src/pages/customers.tsx", stat: "+42 -8" },
              { badge: "M", badgeClass: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]", file: "src/lib/contracts.ts", stat: "+21 -2" },
              { badge: "A", badgeClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", file: "src/components/contract-filter.tsx", stat: "+88" },
            ].map((change) => (
              <div
                key={change.file}
                className="grid grid-cols-[42px_1fr_60px] items-center gap-2.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 font-mono text-xs"
              >
                <span className={`rounded-full border px-2 py-0.5 text-center text-xs font-semibold ${change.badgeClass}`}>
                  {change.badge}
                </span>
                <span className="truncate">{change.file}</span>
                <span className="text-right text-[hsl(var(--muted-foreground))]">{change.stat}</span>
              </div>
            ))}
          </div>

          <pre className="min-h-[240px] overflow-auto rounded-lg bg-[#101827] p-3.5 font-mono text-xs leading-[1.65] text-blue-100">
            <code>
              <span className="text-red-300">- const rows = await loadCustomers()</span>{"\n"}
              <span className="text-green-300">+ const rows = await loadCustomers({"{"} contractState {"}"})</span>{"\n\n"}
              <span className="text-green-300">+ if (contractRisk === "overdue") {"{"}</span>{"\n"}
              <span className="text-green-300">+   rowClassName = "risk-overdue"</span>{"\n"}
              <span className="text-green-300">+ {"}"}</span>
            </code>
          </pre>
        </div>
      </div>

      {/* Commit */}
      <aside className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          提交
        </h3>
        <div className="grid gap-3 bg-[hsl(var(--muted))]/50 p-3.5 [align-content:start]">
          <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <span className="text-sm">测试</span>
            <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
              passed
            </span>
          </div>
          <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <span className="text-sm">提交说明</span>
            <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary))]">
              已生成
            </span>
          </div>
          <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
            feat: 增加客户合同状态筛选与逾期标记
          </p>
          <button
            type="button"
            className="rounded-lg bg-[hsl(var(--primary))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary-foreground))] hover:opacity-90"
          >
            提交并推送
          </button>
          <button
            type="button"
            className="rounded-lg border border-[hsl(var(--primary))]/30 bg-[hsl(var(--card))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10"
          >
            只保存本地提交
          </button>
        </div>
      </aside>
    </div>
  )
}

// ── Service Panel ──────────────────────────────────────────────────────────

const SERVICES = [
  {
    name: "frontend",
    status: "running" as const,
    lines: [
      { label: "端口", value: "4173" },
      { label: "命令", value: "pnpm dev --host 0.0.0.0" },
    ],
  },
  {
    name: "supabase-lite",
    status: "running" as const,
    lines: [
      { label: "端口", value: "54321" },
      { label: "模块", value: "Postgres / Auth / Storage" },
    ],
  },
  {
    name: "blade-agent",
    status: "running" as const,
    lines: [
      { label: "端点", value: "/v1/agent/run" },
      { label: "Skill", value: "kanban, coding, deploy" },
    ],
  },
]

function ServicePanel() {
  return (
    <div className="grid min-h-[max(560px,calc(100vh-180px))] grid-cols-2 gap-3">
      {/* Services */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          服务
        </h3>
        <div className="grid gap-3 bg-[hsl(var(--muted))]/50 p-3.5 [align-content:start]">
          {SERVICES.map((svc) => (
            <article key={svc.name} className="grid gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-sm">{svc.name}</strong>
                <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  {svc.status}
                </span>
              </div>
              {svc.lines.map((line) => (
                <div
                  key={line.label}
                  className="grid grid-cols-[86px_1fr] gap-2 text-[13px]"
                >
                  <span className="text-[hsl(var(--muted-foreground))]">{line.label}</span>
                  <span className="truncate font-mono">{line.value}</span>
                </div>
              ))}
            </article>
          ))}
        </div>
      </div>

      {/* Logs */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          日志
        </h3>
        <div className="grid gap-3 bg-[hsl(var(--muted))]/50 p-3.5 [align-content:start]">
          <pre className="min-h-[220px] overflow-auto rounded-lg bg-[#101827] p-3.5 font-mono text-xs leading-[1.65] text-blue-100">
            <code>
              [15:42:11] vite ready in 418 ms{"\n"}
              [15:42:17] route /customers hot updated{"\n"}
              [15:42:20] supabase query customers contract_state=expired{"\n"}
              [15:42:24] blade-agent task completed: update customer list{"\n"}
              [15:42:28] preview healthcheck 200 OK
            </code>
          </pre>
          <button
            type="button"
            className="rounded-lg bg-[hsl(var(--primary))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary-foreground))] hover:opacity-90"
          >
            打开预览
          </button>
          <button
            type="button"
            className="rounded-lg border border-[hsl(var(--primary))]/30 bg-[hsl(var(--card))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10"
          >
            重启服务
          </button>
        </div>
      </div>
    </div>
  )
}
