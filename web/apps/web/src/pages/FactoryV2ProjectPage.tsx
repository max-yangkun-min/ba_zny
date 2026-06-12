import { CenterPanel } from "@/components/layout/CenterPanel"
import { FactoryV2Header } from "@/components/layout/FactoryV2Header"
import { FactoryV2BoardPanel } from "@/components/factory-v2/FactoryV2BoardPanel"
import {
  sessionsApi,
  useChatStore,
  useSessionStore,
  useUiBridgeStore,
  type MessageContentPart,
  type MessageContent,
} from "@blade-hq/agent-kit/react"
import type { PublishedApp } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import Editor, { loader } from "@monaco-editor/react"
import { AgentConfigModal } from "@/components/factory-v2/AgentConfigModal"
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  Code2,
  GitBranch,
  RefreshCw,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Rocket,
  Save,
  Server,
  Settings,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute } from "wouter"
import * as monaco from "monaco-editor"
import "monaco-editor/min/vs/editor/editor.main.css"
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/ai-elements/file-tree"

// ── Types & API ────────────────────────────────────────────────────────────

const API = "/api/factory-v2"
const PROJECT_BRIDGE_KEY_PREFIX = "factory-v2-project-session-init"

interface FactoryV2Project {
  id: number
  name: string
  description: string
  dir_path: string
  gitea_repo: string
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

interface FactoryV2BoardTask {
  id: number
  project_id: number
  title: string
  description: string
  status: string
  assignee_type: "user" | "agent"
  assignee_name: string
  agent_config_id: number | null
  session_id: string | null
  solution_id: string | null
  biz_role_id: string | null
  created_at: string
  updated_at: string
}


interface FactoryV2DirEntry {
  name: string
  path: string
  is_dir: boolean
}

interface FactoryV2FileContent {
  path: string
  name: string
  content: string
}

interface FactoryV2GitChange {
  path: string
  index_status: string
  worktree_status: string
  status: "modified" | "staged" | "untracked"
}

interface FactoryV2GitStatus {
  is_git: boolean
  has_project_repo: boolean
  project_repo: string
  branch: string
  remote_url: string
  changes: FactoryV2GitChange[]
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

async function fetchBoardTasks(projectId: string): Promise<FactoryV2BoardTask[]> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

async function createBoardTask(
  projectId: string,
  payload: {
    title: string
    description: string
    status: string
    assignee_type: "user" | "agent"
    assignee_name: string
    agent_config_id?: number | null
  },
): Promise<FactoryV2BoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to create board task")
  return resp.json()
}

async function updateBoardTask(projectId: string, taskId: number, payload: Record<string, unknown>): Promise<FactoryV2BoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update board task")
  return resp.json()
}

async function markTaskSessionForAutoTitle(sessionId: string, taskId: number): Promise<void> {
  const resp = await fetch(`/api/sessions/${sessionId}/upset_extra_info`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      extra: {
        source: "factory_v2_task",
        task_id: String(taskId),
        auto_title_after_user_messages: 1,
      },
    }),
  })
  if (!resp.ok) throw new Error("Failed to mark task session")
}

async function fetchProjectPublishedApps(projectId: string): Promise<PublishedApp[]> {
  const resp = await fetch(`${API}/projects/${projectId}/published-apps`)
  if (!resp.ok) return []
  const data: { items: PublishedApp[] } = await resp.json()
  return data.items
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

async function fetchDirEntries(dirPath: string): Promise<FactoryV2DirEntry[]> {
  const resp = await fetch(`/api/factory-v2/ls/${encodeURIComponent(dirPath)}`)
  if (!resp.ok) throw new Error("Failed to load directory")
  return resp.json()
}

function sortDirEntries(entries: FactoryV2DirEntry[]) {
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
    return a.name.localeCompare(b.name, "zh-CN")
  })
}

async function fetchProjectFile(projectId: string, filePath: string): Promise<FactoryV2FileContent> {
  const resp = await fetch(`/api/factory-v2/projects/${projectId}/files/${encodeURIComponent(filePath)}`)
  if (!resp.ok) throw new Error("Failed to load file")
  return resp.json()
}

async function saveProjectFile(projectId: string, filePath: string, content: string): Promise<void> {
  const resp = await fetch(`/api/factory-v2/projects/${projectId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  })
  if (!resp.ok) throw new Error("Failed to save file")
}

async function fetchGitStatus(projectId: string): Promise<FactoryV2GitStatus> {
  const resp = await fetch(`${API}/projects/${projectId}/git/status`)
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function initProjectGit(projectId: string): Promise<void> {
  const resp = await fetch(`${API}/projects/${projectId}/git/init`, { method: "POST" })
  if (!resp.ok) throw new Error(await resp.text())
}

async function stageProjectChanges(projectId: string): Promise<void> {
  const resp = await fetch(`${API}/projects/${projectId}/git/stage`, { method: "POST" })
  if (!resp.ok) throw new Error(await resp.text())
}

async function stageProjectChange(projectId: string, path: string): Promise<void> {
  const resp = await fetch(`${API}/projects/${projectId}/git/stage-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

async function commitAndPushProject(projectId: string, message: string): Promise<void> {
  const resp = await fetch(`${API}/projects/${projectId}/git/commit-push`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

async function fetchGitFileDiff(projectId: string, path: string): Promise<{ type: "new" | "diff"; content: string }> {
  const resp = await fetch(`${API}/projects/${projectId}/git/diff?path=${encodeURIComponent(path)}`)
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

loader.config({ monaco })

const SAVE_KEY = monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS

// ── Agent config (from DB) ─────────────────────────────────────────────────

interface FactoryV2AgentConfig {
  id: number
  project_id: number
  agent_key: string
  alias: string
  solution_id: string
  biz_role_id: string
  sort_order: number
  created_at: string
  updated_at: string
}

async function fetchAgentConfigs(projectId: string): Promise<FactoryV2AgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

// ── Tab definitions ────────────────────────────────────────────────────────

type TabKey = "chat" | "board" | "code" | "git" | "service" | "publish"

const TAB_KEYS = new Set<string>(["chat", "board", "code", "git", "service", "publish"])

const TABS: { key: TabKey; label: string; icon: typeof Bot }[] = [
  { key: "chat", label: "对话", icon: Bot },
  { key: "board", label: "看板", icon: LayoutGrid },
  { key: "code", label: "代码", icon: Code2 },
  { key: "git", label: "Git", icon: GitBranch },
  { key: "service", label: "服务", icon: Server },
  { key: "publish", label: "发布", icon: Rocket },
]

// ── Main component ─────────────────────────────────────────────────────────

export function FactoryV2ProjectPage() {
  const [, paramsWithSession] = useRoute("/factory-v2/:projectId/chat/:sessionId")
  const [, paramsWithTab] = useRoute("/factory-v2/:projectId/:tab")
  const [, paramsBase] = useRoute("/factory-v2/:projectId")
  const [, navigate] = useLocation()
  const projectId = paramsWithSession?.projectId ?? paramsWithTab?.projectId ?? paramsBase?.projectId ?? ""
  const rawTab = paramsWithSession ? "chat" : (paramsWithTab?.tab ?? "")
  const activeTab: TabKey = TAB_KEYS.has(rawTab) ? (rawTab as TabKey) : "chat"
  const urlSessionId = paramsWithSession?.sessionId ?? null

  const projectQuery = useQuery({
    queryKey: ["factory-v2", "project", projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
  })

  const project = projectQuery.data

  const headerGitQuery = useQuery({
    queryKey: ["factory-v2", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
    staleTime: 30_000,
  })
  const headerGit = headerGitQuery.data
  const [showAgentSettings, setShowAgentSettings] = useState(false)

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <FactoryV2Header />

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
          {project?.dir_path ? (
            <span className="truncate rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 font-mono text-xs font-semibold text-blue-600 dark:text-blue-400" title={project.dir_path}>
              {project.dir_path}
            </span>
          ) : null}
          {headerGit?.has_project_repo ? (
            <span
              className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
              title={headerGit.project_repo}
            >
              Gitea 已关联
            </span>
          ) : null}
          <button
            type="button"
            className="shrink-0 rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            onClick={() => setShowAgentSettings(true)}
            title="智能体配置"
          >
            <Settings size={14} />
          </button>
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
              onClick={() => navigate(`/factory-v2/${projectId}/${tab.key}`, { replace: true })}
            >
              <Icon size={15} />
              {tab.label}
            </button>
          )
        })}
      </nav>

      {/* Tab content */}
      <div className={`min-h-0 flex-1 overflow-hidden bg-[hsl(var(--muted))]/50 ${activeTab === "code" ? "p-0" : "p-3"}`}>
        {activeTab === "chat" ? <ChatPanel projectId={projectId} project={project ?? null} urlSessionId={urlSessionId} onSessionChange={(sid) => navigate(`/factory-v2/${projectId}/chat/${sid}`, { replace: true })} /> : null}
        {activeTab === "board" ? <FactoryV2BoardPanel projectId={projectId} project={project ?? null} /> : null}
        {activeTab === "code" ? <CodePanel project={project ?? null} /> : null}
        {activeTab === "git" ? <GitPanel project={project ?? null} /> : null}
        {activeTab === "service" ? <ServicePanel projectId={projectId} /> : null}
        {activeTab === "publish" ? <PublishPanel projectId={projectId} /> : null}
      </div>

      {showAgentSettings ? (
        <AgentConfigModal projectId={projectId} onClose={() => setShowAgentSettings(false)} />
      ) : null}
    </div>
  )
}

// ── Chat Panel ─────────────────────────────────────────────────────────────

type FactoryV2ProjectBrief = Pick<FactoryV2Project, "name" | "description" | "dir_path" | "gitea_repo">

function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

function buildProjectContext(project: FactoryV2ProjectBrief | null) {
  const name = normalizeText(project?.name)
  const description = normalizeText(project?.description)
  const dirPath = normalizeText(project?.dir_path)
  const repo = (project?.gitea_repo ?? "").trim()
  return {
    label: "项目信息",
    content: [
      `项目名称：${name}`,
      `项目描述：${description}`,
      `项目所有路径：${dirPath}。 你需要先切换到${dirPath}并将它作为工作空间开启工作`,
      ...(repo ? [`项目对应仓库：${repo}。你需要工作区路径下.git。如果里面没有对应仓库。git clone仓库到项目路径中`] : []),
    ].join("\n"),
  }
}

function prependProjectContextToMessage(content: MessageContent, project: FactoryV2ProjectBrief | null) {
  const projectContext = buildProjectContext(project).content.trim()
  if (!projectContext) {
    return content
  }

  const prefixPart: MessageContentPart = { type: "text", text: projectContext }

  if (typeof content === "string") {
    const text = content.trim()
    return text.length > 0 ? `${projectContext}\n\n${text}` : projectContext
  }

  if (content.length === 0) {
    return [prefixPart]
  }

  return [
    prefixPart,
    ...content,
  ]
}

function stashBridgePayload(
  sessionId: string,
  payload: { draftAppend?: string | null },
) {
  if (typeof window === "undefined") return
  localStorage.setItem(`${PROJECT_BRIDGE_KEY_PREFIX}:${sessionId}`, JSON.stringify(payload))
}

function getMessageContentText(content: MessageContent): string {
  if (typeof content === "string") return content.trim()
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

function ChatPanel({ projectId, project, urlSessionId, onSessionChange }: { projectId: string; project: FactoryV2Project | null; urlSessionId: string | null; onSessionChange: (sessionId: string) => void }) {
  const queryClient = useQueryClient()
  const registerCreatedSession = useSessionStore((s) => s.registerCreatedSession)
  const [activeSessionId, setActiveSessionIdRaw] = useState<string | null>(urlSessionId)
  const setActiveSessionId = useCallback(
    (sid: string | null) => {
      setActiveSessionIdRaw(sid)
      if (sid) {
        onSessionChange(sid)
      }
    },
    [onSessionChange],
  )
  const [showTypeMenu, setShowTypeMenu] = useState(false)
  const [creatingType, setCreatingType] = useState<string | null>(null)
  const addDraftAppend = useUiBridgeStore((s) => s.addDraftAppend)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  const agentConfigsQuery = useQuery({
    queryKey: ["factory-v2", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const agentConfigs = agentConfigsQuery.data ?? []

  const agentLabelMap = useMemo(
    () => Object.fromEntries(agentConfigs.map((c) => [c.agent_key, c.alias])),
    [agentConfigs],
  )

  const sessionsQuery = useQuery({
    queryKey: ["factory-v2", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const boardTasksQuery = useQuery({
    queryKey: ["factory-v2", "board-tasks", projectId],
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
  })

  const sessions = sessionsQuery.data ?? []
  const boardTasks = boardTasksQuery.data ?? []
  const taskBySessionId = useMemo(
    () =>
      Object.fromEntries(
        boardTasks
          .filter((item): item is FactoryV2BoardTask & { session_id: string } => Boolean(item.session_id))
          .map((item) => [item.session_id, item]),
      ),
    [boardTasks],
  )
  const activeSession = sessions.find((s) => s.session_id === activeSessionId) ?? sessions[0] ?? null
  // Read session intents from session store (auto-generated titles)
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const getSessionTitle = useCallback(
    (factorySession: FactoryV2Session) => {
      const storeSession = allStoreSessions.find((s) => s.id === factorySession.session_id)
      const intent = storeSession?.intent
      const typeLabel = agentLabelMap[factorySession.session_type] ?? factorySession.session_type
      if (intent && intent !== typeLabel) return intent
      return factorySession.label || typeLabel
    },
    [allStoreSessions, agentLabelMap],
  )

  const createSession = useCallback(
    async (agentConfig: FactoryV2AgentConfig) => {
      setCreatingType(agentConfig.agent_key)
      setShowTypeMenu(false)
      try {
        const createdTask = await createBoardTask(projectId, {
          title: `给${agentConfig.alias}智能体的任务`,
          description: "",
          status: "in_progress",
          assignee_type: "agent",
          assignee_name: agentConfig.alias,
          agent_config_id: agentConfig.id,
        })
        await updateBoardTask(projectId, createdTask.id, {
          title: `给${agentConfig.alias}智能体的任务 ${createdTask.id}`,
        })
        const placeholderTitle = `给${agentConfig.alias}智能体的任务 ${createdTask.id}`

        const resp = await fetch("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intent: "",
            solution_id: agentConfig.solution_id || null,
            biz_role_id: agentConfig.biz_role_id || null,
            is_persistent: true,
          }),
        })
        if (!resp.ok) throw new Error("创建会话失败")
        const { session_id: sessionId } = (await resp.json()) as { session_id: string }
        await markTaskSessionForAutoTitle(sessionId, createdTask.id)
        const now = new Date().toISOString()
        registerCreatedSession({
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: agentConfig.solution_id || null,
          biz_role_id: agentConfig.biz_role_id || null,
          is_persistent: true,
        })
        await registerSession(projectId, {
          session_id: sessionId,
          session_type: agentConfig.agent_key,
          label: placeholderTitle,
          solution_id: agentConfig.solution_id,
          biz_role_id: agentConfig.biz_role_id,
        })
        await updateBoardTask(projectId, createdTask.id, {
          session_id: sessionId,
          solution_id: agentConfig.solution_id || null,
          biz_role_id: agentConfig.biz_role_id || null,
          status: "in_progress",
        })

        const payload: { draftAppend?: string | null } = {
          draftAppend: undefined,
        }

        if (agentConfig.agent_key === "coding" && !sessions.some((session) => session.session_type === "coding")) {
          const draftAppend = `进行相关开发工作：${normalizeText(project?.name)}:${normalizeText(project?.description)}`
          addDraftAppend(sessionId, draftAppend)
          payload.draftAppend = draftAppend
        }

        queryClient.setQueryData<FactoryV2Session[]>(["factory-v2", "sessions", projectId], (prev) => {
          const current = prev ?? []
          const newItem: FactoryV2Session = {
            id: 0,
            project_id: Number(projectId),
            session_id: sessionId,
            session_type: agentConfig.agent_key,
            label: placeholderTitle,
            solution_id: agentConfig.solution_id,
            biz_role_id: agentConfig.biz_role_id,
            created_at: now,
          }
          return [newItem, ...current.filter((session) => session.session_id !== sessionId)]
        })
        stashBridgePayload(sessionId, payload)
        setActiveSession(sessionId)
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "sessions", projectId] })
        setActiveSessionId(sessionId)
      } finally {
        setCreatingType(null)
      }
    },
    [
      addDraftAppend,
      project,
      projectId,
      queryClient,
      registerCreatedSession,
      setActiveSession,
      setActiveSessionId,
      sessions,
    ],
  )

  const openSession = useCallback(
    (session: FactoryV2Session) => {
      const url = session.solution_id
        ? `/sol/${session.solution_id}/sess/${session.session_id}`
        : `/chat/${session.session_id}`
      window.open(url, "_blank", "noopener,noreferrer")
    },
    [],
  )

  const removeSession = useCallback(
    async (session: FactoryV2Session) => {
      try {
        await fetch(`${API}/projects/${projectId}/sessions/${session.session_id}`, { method: "DELETE" })
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "sessions", projectId] })
        if (activeSessionId === session.session_id) {
          setActiveSessionId(null)
        }
      } catch { /* ignore */ }
    },
    [projectId, queryClient, activeSessionId, setActiveSessionId],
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
            <div className="absolute right-2 top-full z-10 mt-1 w-48 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-lg">
              {agentConfigs.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-[hsl(var(--muted))]"
                  onClick={() => void createSession(c)}
                >
                  {c.alias || c.agent_key}
                </button>
              ))}
              {agentConfigs.length === 0 ? (
                <p className="px-3 py-2.5 text-xs text-[hsl(var(--muted-foreground))]">暂无智能体，请先配置</p>
              ) : null}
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
            const typeLabel = agentLabelMap[session.session_type] ?? session.session_type
            const title = getSessionTitle(session)
            return (
              <div
                key={session.session_id}
                className={`group flex items-start border-b border-[hsl(var(--border))] ${
                  isActive ? "bg-[hsl(var(--primary))]/10" : "bg-transparent hover:bg-[hsl(var(--muted))]"
                }`}
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 px-3.5 py-3 text-left"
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
                <button
                  type="button"
                  className="mr-2 mt-3 grid h-5 w-5 shrink-0 place-items-center rounded opacity-0 transition-opacity hover:bg-[hsl(var(--muted))] group-hover:opacity-100"
                  title="从项目中移除"
                  onClick={() => void removeSession(session)}
                >
                  <X size={12} className="text-[hsl(var(--muted-foreground))]" />
                </button>
              </div>
            )
          })
        )}
      </aside>

      {/* Session preview */}
      {activeSession ? (
        <SessionPreview
          session={activeSession}
          title={getSessionTitle(activeSession)}
          onOpenFull={() => openSession(activeSession)}
          project={project}
          task={taskBySessionId[activeSession.session_id] ?? null}
          onTaskTitleChange={async (taskId, nextTitle) => {
            await updateBoardTask(projectId, taskId, { title: nextTitle })
            void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
          }}
          onTaskDescriptionChange={async (taskId, nextDescription) => {
            await updateBoardTask(projectId, taskId, { description: nextDescription })
            void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
          }}
        />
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
  project,
  task,
  onTaskTitleChange,
  onTaskDescriptionChange,
}: {
  session: FactoryV2Session
  title: string
  onOpenFull: () => void
  project: FactoryV2Project | null
  task: FactoryV2BoardTask | null
  onTaskTitleChange: (taskId: number, nextTitle: string) => Promise<void>
  onTaskDescriptionChange: (taskId: number, nextDescription: string) => Promise<void>
}) {
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const patchSession = useSessionStore((s) => s.patchSession)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessionId = session.session_id

  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")
  const existingMessages = useChatStore((state) => state.messages[sessionId])
  const isFirstSend = (existingMessages?.length ?? 0) === 0
  const syncedDescriptionRef = useRef<string | null>(null)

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
      if (task) {
        await onTaskTitleChange(task.id, trimmed)
      }
    }
    setEditing(false)
  }, [editValue, title, sessionId, patchSession, task, onTaskTitleChange])

  const onBeforeSend = useCallback(
    (content: MessageContent) => {
      if (!isFirstSend) {
        return content
      }

      return prependProjectContextToMessage(content, project)
    },
    [isFirstSend, project],
  )

  useEffect(() => {
    if (!task || normalizeText(task.description) || !existingMessages?.length) return
    const firstUserMessage = existingMessages.find((message) => message.role === "user")
    if (!firstUserMessage) return
    const description = getMessageContentText(firstUserMessage.content)
    if (!description || syncedDescriptionRef.current === description) return
    syncedDescriptionRef.current = description
    void onTaskDescriptionChange(task.id, description)
  }, [existingMessages, onTaskDescriptionChange, task])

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
          <CenterPanel onBeforeSend={onBeforeSend} />
        )}
      </div>
    </div>
  )
}

// ── Code Panel ─────────────────────────────────────────────────────────────

interface OpenFileTab {
  path: string
  name: string
  content: string
  originalContent: string
  language: string
  isLoading: boolean
  error: string | null
}

function getFileLanguage(name: string) {
  const lower = name.toLowerCase()
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript"
  if (lower.endsWith(".js") || lower.endsWith(".jsx")) return "javascript"
  if (lower.endsWith(".json")) return "json"
  if (lower.endsWith(".md")) return "markdown"
  if (lower.endsWith(".css")) return "css"
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html"
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml"
  if (lower.endsWith(".py")) return "python"
  if (lower.endsWith(".go")) return "go"
  if (lower.endsWith(".sh")) return "shell"
  if (lower.endsWith(".sql")) return "sql"
  return "plaintext"
}

function CodePanel({ project }: { project: FactoryV2Project | null }) {
  const projectId = String(project?.id ?? "")
  const rootPath = project?.dir_path?.trim() || "/root"
  const [selectedTreePath, setSelectedTreePath] = useState<string | null>(null)
  const [openTabs, setOpenTabs] = useState<OpenFileTab[]>([])
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveHandlerRef = useRef<(() => Promise<void>) | null>(null)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
  const [pathKinds, setPathKinds] = useState<Map<string, "dir" | "file">>(new Map())

  useEffect(() => {
    setSelectedTreePath(null)
    setOpenTabs([])
    setActiveFilePath(null)
    setSaveError(null)
    setExpandedPaths(new Set([rootPath]))
    setPathKinds(new Map([[rootPath, "dir"]]))
  }, [rootPath])

  const treeQuery = useQuery({
    queryKey: ["factory-v2", "dir-entries", projectId, rootPath],
    queryFn: () => fetchDirEntries(rootPath),
    enabled: !!projectId,
    select: sortDirEntries,
  })

  const handleEntriesLoaded = useCallback((entries: FactoryV2DirEntry[]) => {
    if (!entries.length) return
    setPathKinds((prev) => {
      const next = new Map(prev)
      for (const entry of entries) {
        next.set(entry.path, entry.is_dir ? "dir" : "file")
      }
      return next
    })
  }, [])

  useEffect(() => {
    if (!treeQuery.data) return
    handleEntriesLoaded(treeQuery.data)
  }, [handleEntriesLoaded, treeQuery.data])

  const activeTab = useMemo(
    () => openTabs.find((tab) => tab.path === activeFilePath) ?? null,
    [activeFilePath, openTabs],
  )

  const openFile = useCallback(
    async (path: string, name?: string) => {
      setSelectedTreePath(path)
      setActiveFilePath(path)
      setSaveError(null)

      const existing = openTabs.find((tab) => tab.path === path)
      if (existing) return

      const fileName = name ?? path.split("/").filter(Boolean).at(-1) ?? path
      setOpenTabs((current) => {
        if (current.some((tab) => tab.path === path)) return current
        return [
          ...current,
          {
            path,
            name: fileName,
            content: "",
            originalContent: "",
            language: getFileLanguage(fileName),
            isLoading: true,
            error: null,
          },
        ]
      })

      try {
        const file = await fetchProjectFile(projectId, path)
        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === path
              ? {
                  ...tab,
                  name: file.name,
                  content: file.content,
                  originalContent: file.content,
                  language: getFileLanguage(file.name),
                  isLoading: false,
                  error: null,
                }
              : tab,
          ),
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : "无法打开文件"
        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === path
              ? {
                  ...tab,
                  isLoading: false,
                  error: message,
                }
              : tab,
          ),
        )
      }
    },
    [openTabs, projectId],
  )

  const handleSave = useCallback(async () => {
    if (!projectId || !activeTab || activeTab.isLoading) return
    setSaveError(null)
    try {
      await saveProjectFile(projectId, activeTab.path, activeTab.content)
      setOpenTabs((current) =>
        current.map((tab) =>
          tab.path === activeTab.path
            ? {
                ...tab,
                originalContent: tab.content,
                error: null,
              }
            : tab,
        ),
      )
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败")
    }
  }, [activeTab, projectId])

  useEffect(() => {
    saveHandlerRef.current = handleSave
  }, [handleSave])

  const closeTab = useCallback(
    (path: string) => {
      setOpenTabs((current) => current.filter((tab) => tab.path !== path))
      setActiveFilePath((current) => {
        if (current !== path) return current
        const remaining = openTabs.filter((tab) => tab.path !== path)
        return remaining.at(-1)?.path ?? null
      })
    },
    [openTabs],
  )

  const handleEditorChange = useCallback(
    (value: string | undefined) => {
      if (!activeTab) return
      const nextContent = value ?? ""
      setOpenTabs((current) =>
        current.map((tab) =>
          tab.path === activeTab.path
            ? {
                ...tab,
                content: nextContent,
              }
            : tab,
        ),
      )
    },
    [activeTab],
  )

  const treeSelectedPath = selectedTreePath ?? activeFilePath ?? rootPath

  return (
    <div className="grid h-full min-h-0 grid-cols-[320px_1fr] gap-0">
      <section className="flex min-h-0 flex-col">
        <div className="px-1.5 pb-1 pt-0.5">
          <h3 className="truncate text-[11px] font-semibold uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
            Explorer
          </h3>
          <p className="truncate text-[12px] font-semibold text-[hsl(var(--foreground))]">{rootPath}</p>
        </div>

        <div className="min-h-0 flex-1">
          {treeQuery.isLoading ? (
            <div className="flex min-h-[420px] items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
              加载目录中...
            </div>
          ) : treeQuery.isError || !treeQuery.data ? (
            <div className="flex min-h-[420px] items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
              无法加载目录
            </div>
          ) : (
            <FileTree
              className="factory-v2-filetree h-full !rounded-none !border-0 !bg-transparent p-0 font-sans text-[12px] leading-5 [&>div]:p-1 [&_.size-4.text-primary]:hidden [&_.ml-4]:ml-2 [&_.border-l]:border-l-[hsl(var(--border))] [&_.rounded.px-2.py-1]:!px-1.5 [&_.rounded.px-2.py-1]:!py-0.5 [&_.border-none.bg-transparent.px-2.py-1]:!px-1.5 [&_.border-none.bg-transparent.px-2.py-1]:!py-0.5"
              expanded={expandedPaths}
              onExpandedChange={setExpandedPaths}
              selectedPath={treeSelectedPath ?? undefined}
              onSelect={(path) => {
                setSelectedTreePath(path)
                if (pathKinds.get(path) === "dir") return
                void openFile(path)
              }}
            >
              {treeQuery.data.map((entry) =>
                entry.is_dir ? (
                  <FactoryV2TreeNodeView
                    key={entry.path}
                    projectId={projectId}
                    path={entry.path}
                    name={entry.name}
                    expandedPaths={expandedPaths}
                    onEntriesLoaded={handleEntriesLoaded}
                  />
                ) : (
                  <FileTreeFile key={entry.path} path={entry.path} name={entry.name} />
                ),
              )}
            </FileTree>
          )}
        </div>
      </section>

      <section className="flex min-h-0 flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[-2px_0_8px_rgba(0,0,0,0.08)]">
        {openTabs.length > 0 ? (
          <div className="flex items-end justify-between gap-2 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-2">
            <div className="flex items-end gap-1">
              {openTabs.map((tab) => {
                const isActive = tab.path === activeFilePath
                const isDirty = tab.content !== tab.originalContent
                return (
                  <div
                    key={tab.path}
                    className={`flex min-w-0 items-center border-x border-t text-xs transition-colors ${
                      isActive
                        ? "border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                        : "border-transparent bg-[hsl(var(--muted))]/20 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))]"
                    }`}
                  >
                    <button
                      type="button"
                      className="flex min-w-0 items-center gap-2 px-3 py-1 text-left"
                      onClick={() => {
                        setActiveFilePath(tab.path)
                        setSelectedTreePath(tab.path)
                      }}
                    >
                      <span className="min-w-0 truncate">{tab.name}</span>
                      {isDirty ? <span className="shrink-0 h-2 w-2 rounded-full bg-[hsl(var(--foreground))]/70" /> : null}
                    </button>
                    <button
                      type="button"
                      className="mr-1 grid h-4 w-4 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={(e) => {
                        e.stopPropagation()
                        closeTab(tab.path)
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                )
              })}
            </div>
            <button
              type="button"
              className="mb-0.5 mr-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
              disabled={!activeTab || activeTab.isLoading || activeTab.content === activeTab.originalContent}
              onClick={() => void handleSave()}
              title="保存"
              aria-label="保存"
            >
              <Save size={14} />
            </button>
          </div>
        ) : null}

        <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/25 px-2.5 py-0.5">
          <div className="truncate text-[10px] leading-none text-[hsl(var(--muted-foreground))]">
            {activeTab?.path ? `❯ ${activeTab.path}` : "❯ 选择一个文件开始编辑"}
          </div>
        </div>

        {saveError ? (
          <div className="border-b border-[hsl(var(--border))] bg-red-500/10 px-3.5 py-2 text-xs text-red-600">
            {saveError}
          </div>
        ) : null}

        <div className="min-h-[520px] flex-1 bg-white">
          {!activeTab ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              选择一个文本文件开始编辑
            </div>
          ) : activeTab.isLoading ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              加载文件中...
            </div>
          ) : activeTab.error ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              {activeTab.error}
            </div>
          ) : (
            <Editor
              key={activeTab.path}
              height="100%"
              language={activeTab.language}
              theme="vs"
              value={activeTab.content}
              onChange={handleEditorChange}
              onMount={(editor) => {
                editor.addAction({
                  id: "factory-v2-save",
                  label: "保存",
                  keybindings: [SAVE_KEY],
                  run: () => {
                    void saveHandlerRef.current?.()
                  },
                })
              }}
              options={{
                minimap: { enabled: false },
                fontSize: 13,
                lineNumbers: "on",
                scrollBeyondLastLine: false,
                automaticLayout: true,
                wordWrap: "on",
                tabSize: 2,
                padding: { top: 12, bottom: 12 },
                renderWhitespace: "selection",
                bracketPairColorization: { enabled: true },
              }}
            />
          )}
        </div>
      </section>
    </div>
  )
}

function FactoryV2TreeNodeView({
  projectId,
  path,
  name,
  expandedPaths,
  onEntriesLoaded,
}: {
  projectId: string
  path: string
  name: string
  expandedPaths: Set<string>
  onEntriesLoaded: (entries: FactoryV2DirEntry[]) => void
}) {
  const isExpanded = expandedPaths.has(path)
  const query = useQuery({
    queryKey: ["factory-v2", "dir-entries", projectId, path],
    queryFn: () => fetchDirEntries(path),
    enabled: isExpanded && Boolean(projectId),
    staleTime: 30_000,
    select: sortDirEntries,
  })

  useEffect(() => {
    if (query.data) {
      onEntriesLoaded(query.data)
    }
  }, [query.data, onEntriesLoaded])

  return (
    <FileTreeFolder path={path} name={name}>
      {isExpanded ? (
        query.isLoading ? (
          <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
        ) : query.data?.map((entry) =>
          entry.is_dir ? (
            <FactoryV2TreeNodeView
              key={entry.path}
              projectId={projectId}
              path={entry.path}
              name={entry.name}
              expandedPaths={expandedPaths}
              onEntriesLoaded={onEntriesLoaded}
            />
          ) : (
            <FileTreeFile key={entry.path} path={entry.path} name={entry.name} />
          ),
        )
      ) : null}
    </FileTreeFolder>
  )
}

// ── Git Panel ──────────────────────────────────────────────────────────────

function formatGitError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  try {
    const parsed = JSON.parse(message) as { detail?: string }
    return parsed.detail || message
  } catch {
    return message
  }
}

function gitChangeLabel(change: FactoryV2GitChange) {
  if (change.status === "staged") return { label: "Added", className: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" }
  if (change.status === "untracked") return { label: "New", className: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400" }
  return { label: "Modified", className: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]" }
}

function DiffView({ type, content }: { type: "new" | "diff"; content: string }) {
  if (type === "new") {
    return (
      <pre className="h-full overflow-auto font-mono text-xs leading-5">
        {content.split("\n").map((line, i) => (
          <div key={i} className="flex">
            <span className="inline-block w-10 shrink-0 select-none pr-2 text-right text-emerald-600/60">{i + 1}</span>
            <span className="flex-1 whitespace-pre bg-emerald-500/10 px-2 text-emerald-800 dark:text-emerald-300">{line}</span>
          </div>
        ))}
      </pre>
    )
  }

  const lines = content.split("\n")
  return (
    <pre className="h-full overflow-auto font-mono text-xs leading-5">
      {lines.map((line, i) => {
        let bg = ""
        let fg = "text-[hsl(var(--foreground))]"
        let numColor = "text-[hsl(var(--muted-foreground))]/50"
        if (line.startsWith("+++") || line.startsWith("---")) {
          bg = "bg-[hsl(var(--muted))]/70"
          fg = "text-[hsl(var(--foreground))] font-semibold"
        } else if (line.startsWith("@@")) {
          bg = "bg-blue-500/10"
          fg = "text-blue-700 dark:text-blue-400"
          numColor = "text-blue-500/50"
        } else if (line.startsWith("+")) {
          bg = "bg-emerald-500/15"
          fg = "text-emerald-800 dark:text-emerald-300"
          numColor = "text-emerald-600/60"
        } else if (line.startsWith("-")) {
          bg = "bg-red-500/15"
          fg = "text-red-800 dark:text-red-300"
          numColor = "text-red-600/60"
        }
        return (
          <div key={i} className={`flex ${bg}`}>
            <span className={`inline-block w-10 shrink-0 select-none pr-2 text-right ${numColor}`}>{i + 1}</span>
            <span className={`flex-1 whitespace-pre px-2 ${fg}`}>{line}</span>
          </div>
        )
      })}
    </pre>
  )
}

function GitPanel({ project }: { project: FactoryV2Project | null }) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  const [message, setMessage] = useState("chore: 更新项目文件")
  const [actionError, setActionError] = useState("")
  const [actionStatus, setActionStatus] = useState("")
  const [runningAction, setRunningAction] = useState<"init" | "stage" | "push" | null>(null)
  const [stagingPath, setStagingPath] = useState<string | null>(null)
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null)

  const diffQuery = useQuery({
    queryKey: ["factory-v2", "git-diff", projectId, selectedDiffPath],
    queryFn: () => fetchGitFileDiff(projectId, selectedDiffPath!),
    enabled: !!projectId && !!selectedDiffPath,
  })

  const gitQuery = useQuery({
    queryKey: ["factory-v2", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
  })

  const gitStatus = gitQuery.data ?? null
  const changes = gitStatus?.changes ?? []
  const stagedCount = changes.filter((change) => change.index_status !== " " && change.index_status !== "?").length
  const canCommit = Boolean(gitStatus?.is_git && gitStatus.has_project_repo && stagedCount > 0 && message.trim())

  const refreshGit = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["factory-v2", "git-status", projectId] })
  }, [projectId, queryClient])

  const runAction = useCallback(
    async (action: "init" | "stage" | "push") => {
      setRunningAction(action)
      setActionError("")
      setActionStatus("")
      try {
        if (action === "init") {
          const ok = window.confirm("当前项目没有被 Git 管理，是否需要初始化？")
          if (!ok) return
          await initProjectGit(projectId)
          setActionStatus("已初始化 Git")
        } else if (action === "stage") {
          await stageProjectChanges(projectId)
          setActionStatus("已添加变更")
        } else {
          await commitAndPushProject(projectId, message.trim())
          setActionStatus("已提交并推送")
        }
        refreshGit()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setRunningAction(null)
      }
    },
    [message, projectId, refreshGit],
  )

  const stageOneChange = useCallback(
    async (path: string) => {
      setStagingPath(path)
      setActionError("")
      setActionStatus("")
      try {
        await stageProjectChange(projectId, path)
        setActionStatus(`已添加 ${path}`)
        refreshGit()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setStagingPath(null)
      }
    },
    [projectId, refreshGit],
  )

  if (!project) {
    return (
      <div className="grid h-full place-items-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm text-[hsl(var(--muted-foreground))]">
        项目加载中...
      </div>
    )
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_320px] gap-3">
      <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3.5 py-2.5">
          <h3 className="text-[13px] font-extrabold">变更集</h3>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="刷新"
            onClick={refreshGit}
          >
            <RefreshCw size={13} className={gitQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {gitQuery.isLoading ? (
            <div className="flex items-center gap-2 p-3.5 text-sm text-[hsl(var(--muted-foreground))]">
              <Loader2 size={14} className="animate-spin" />
              加载中...
            </div>
          ) : !gitStatus?.is_git ? (
            <div className="grid gap-3 p-4">
              <strong className="text-sm">当前项目没有被 Git 管理</strong>
              <p className="text-sm text-[hsl(var(--muted-foreground))]">
                初始化后可以查看变更并添加到提交中。
              </p>
              <button
                type="button"
                className="w-fit rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm font-bold text-[hsl(var(--primary-foreground))] disabled:opacity-60"
                disabled={runningAction === "init"}
                onClick={() => void runAction("init")}
              >
                {runningAction === "init" ? "初始化中..." : "初始化 Git"}
              </button>
            </div>
          ) : (
            <>
              {/* File list */}
              <div className={`shrink-0 overflow-y-auto overscroll-contain bg-[hsl(var(--muted))]/50 p-3.5 ${selectedDiffPath ? "max-h-[40%]" : "min-h-0 flex-1"}`}>
                <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
                  <div className="min-w-0">
                    <strong className="block truncate font-mono text-[13px]">{gitStatus.branch}</strong>
                    <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
                      {gitStatus.project_repo || "未绑定项目仓库"}
                    </span>
                  </div>
                  <span className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-semibold ${
                    gitStatus.has_project_repo
                      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                      : "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                  }`}
                  >
                    {gitStatus.has_project_repo ? "仓库已绑定" : "未绑定仓库"}
                  </span>
                </div>

                {changes.length === 0 ? (
                  <p className="mt-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    没有未提交的变更
                  </p>
                ) : (
                  <div className="mt-2 grid gap-2">
                    {changes.map((change) => {
                      const label = gitChangeLabel(change)
                      const canStage = change.status === "modified" || change.status === "untracked"
                      const isSelected = selectedDiffPath === change.path
                      return (
                        <div
                          key={`${change.index_status}${change.worktree_status}:${change.path}`}
                          className={`grid cursor-pointer grid-cols-[88px_1fr_42px_24px] items-center gap-2.5 rounded-lg border px-3 py-2.5 font-mono text-xs transition-colors ${
                            isSelected
                              ? "border-[hsl(var(--primary))]/40 bg-[hsl(var(--primary))]/5"
                              : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:bg-[hsl(var(--muted))]"
                          }`}
                          onClick={() => setSelectedDiffPath(isSelected ? null : change.path)}
                          onKeyDown={(e) => { if (e.key === "Enter") setSelectedDiffPath(isSelected ? null : change.path) }}
                        >
                          <span className={`rounded-full border px-2 py-0.5 text-center font-sans text-xs font-semibold ${label.className}`}>
                            {label.label}
                          </span>
                          <span className="truncate">{change.path}</span>
                          <span className="text-right text-[hsl(var(--muted-foreground))]">
                            {change.index_status}{change.worktree_status}
                          </span>
                          {canStage ? (
                            <button
                              type="button"
                              className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                              title="添加到已暂存"
                              disabled={stagingPath === change.path || runningAction !== null}
                              onClick={(e) => { e.stopPropagation(); void stageOneChange(change.path) }}
                            >
                              {stagingPath === change.path ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                            </button>
                          ) : (
                            <span />
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Diff preview */}
              {selectedDiffPath ? (
                <div className="min-h-0 flex-1 border-t border-[hsl(var(--border))]">
                  <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3.5 py-2">
                    <span className="truncate font-mono text-xs font-semibold">{selectedDiffPath}</span>
                    <button
                      type="button"
                      className="grid h-5 w-5 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={() => setSelectedDiffPath(null)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto" style={{ height: "calc(100% - 33px)" }}>
                    {diffQuery.isLoading ? (
                      <div className="flex items-center gap-2 p-3.5 text-xs text-[hsl(var(--muted-foreground))]">
                        <Loader2 size={12} className="animate-spin" /> 加载中...
                      </div>
                    ) : diffQuery.isError ? (
                      <p className="p-3.5 text-xs text-red-500">加载失败</p>
                    ) : (
                      <DiffView type={diffQuery.data?.type ?? "diff"} content={diffQuery.data?.content ?? ""} />
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <h3 className="border-b border-[hsl(var(--border))] px-3.5 py-3 text-[13px] font-extrabold">
          提交
        </h3>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[hsl(var(--muted))]/50 p-3.5">
          <div className="grid gap-3 [align-content:start]">
          <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <span className="block text-xs font-bold text-[hsl(var(--muted-foreground))]">当前目录</span>
            <span className="mt-1 block truncate font-mono text-xs">{project.dir_path}</span>
          </div>

          <button
            type="button"
            className="rounded-lg border border-[hsl(var(--primary))]/30 bg-[hsl(var(--card))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!gitStatus?.is_git || changes.length === 0 || runningAction !== null}
            onClick={() => void runAction("stage")}
          >
            {runningAction === "stage" ? "添加中..." : "添加全部变更"}
          </button>

          <label className="grid gap-1.5 text-sm">
            <span className="font-bold">提交说明</span>
            <textarea
              className="min-h-24 resize-none rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
            />
          </label>

          {!gitStatus?.has_project_repo ? (
            <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
              项目没有绑定仓库，不能提交和推送。
            </p>
          ) : stagedCount === 0 ? (
            <p className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
              请先添加变更，再提交并推送。
            </p>
          ) : null}

          {actionError ? (
            <p className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-400">
              {actionError}
            </p>
          ) : null}
          {actionStatus ? (
            <p className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
              {actionStatus}
            </p>
          ) : null}

          <button
            type="button"
            className="rounded-lg bg-[hsl(var(--primary))] px-3.5 py-2.5 text-sm font-extrabold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!canCommit || runningAction !== null}
            onClick={() => void runAction("push")}
          >
            {runningAction === "push" ? "提交中..." : "提交并推送"}
          </button>
          </div>
        </div>
      </aside>
    </div>
  )
}

// ── Publish Panel ──────────────────────────────────────────────────────────

const PUBLISH_STATUS_LABELS: Record<string, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
}

const PUBLISH_STATUS_DOT: Record<string, string> = {
  running: "bg-emerald-500",
  restarting: "bg-amber-400 animate-pulse",
  exited: "bg-[hsl(var(--muted-foreground))]/50",
}

function resolvePublishedAppUrl(url: string): string {
  if (typeof window === "undefined") return url
  return url.replace("{HOST}", window.location.hostname)
}

function formatPublishTime(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "—"
  const millis = value > 10_000_000_000 ? value : value * 1000
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(millis))
}

function PublishPanel({ projectId }: { projectId: string }) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)

  const sessionsQuery = useQuery({
    queryKey: ["factory-v2", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const _projectSessions = sessionsQuery.data ?? []
  const appsQuery = useQuery({
    queryKey: ["factory-v2", "published-apps", projectId],
    queryFn: () => fetchProjectPublishedApps(projectId),
    enabled: !!projectId,
    refetchInterval: 15_000,
  })

  const apps = appsQuery.data ?? []
  const activeApp = useMemo(
    () =>
      selectedSessionId
        ? apps.find((a) => a.session_id === selectedSessionId) ?? apps[0] ?? null
        : apps[0] ?? null,
    [apps, selectedSessionId],
  )

  return (
    <div className="grid h-full grid-cols-[280px_1fr] gap-3">
      {/* Left */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3.5 py-2.5">
          <h3 className="text-[13px] font-extrabold">发布服务</h3>
          <button
            type="button"
            className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="刷新"
            onClick={() => void appsQuery.refetch()}
          >
            <RefreshCw size={12} className={appsQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="overflow-y-auto p-3">
          {sessionsQuery.isLoading || appsQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={14} className="animate-spin" />
              加载中...
            </div>
          ) : apps.length === 0 ? (
            <p className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              当前项目没有已发布的服务。请先在开发会话中发布应用。
            </p>
          ) : (
            <div className="grid gap-2">
              {apps.map((app) => {
                const isActive = activeApp?.session_id === app.session_id
                const dotClass = PUBLISH_STATUS_DOT[app.status] ?? PUBLISH_STATUS_DOT.exited
                const statusLabel = PUBLISH_STATUS_LABELS[app.status] ?? app.status
                return (
                  <button
                    key={app.session_id}
                    type="button"
                    className={`flex flex-col rounded-lg border px-2.5 py-2.5 text-left ${
                      isActive
                        ? "border-[hsl(var(--primary))]/35 bg-[hsl(var(--primary))]/5"
                        : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))]/20"
                    }`}
                    onClick={() => setSelectedSessionId(app.session_id)}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-bold">{app.name}</span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className={`h-2 w-2 rounded-full ${dotClass}`} />
                        <span className="text-[10px] text-[hsl(var(--muted-foreground))]">{statusLabel}</span>
                      </div>
                    </div>
                    <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                      端口 :{app.app_port} → :{app.host_port}
                    </span>
                    <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                      {formatPublishTime(app.created_at)}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right */}
      <PublishDetailPanel app={activeApp} />
    </div>
  )
}

function PublishDetailPanel({ app }: { app: PublishedApp | null }) {
  const serviceUrl = app ? resolvePublishedAppUrl(app.url) : null
  const probe = usePortProbe(serviceUrl ?? "")

  if (!app) {
    return (
      <div className="grid place-items-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 text-sm text-[hsl(var(--muted-foreground))]">
        选择左侧发布服务查看详情
      </div>
    )
  }

  const probeDisplay = getProbeDisplay(serviceUrl ? probe.data : undefined)
  const dotClass = PUBLISH_STATUS_DOT[app.status] ?? PUBLISH_STATUS_DOT.exited
  const statusLabel = PUBLISH_STATUS_LABELS[app.status] ?? app.status

  return (
    <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-[hsl(var(--foreground))]">{app.name}</p>
          <p className="text-[10px] text-[hsl(var(--muted-foreground))]">发布服务详情</p>
        </div>
        {serviceUrl ? (
          <a
            href={serviceUrl}
            target="_blank"
            rel="noreferrer"
            className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="新窗口打开"
          >
            <ArrowUpRight size={14} />
          </a>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden p-4">
        <div className="grid gap-3">
          <div className="grid gap-1.5 rounded-lg border border-[hsl(var(--border))] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-bold text-[hsl(var(--muted-foreground))]">运行状态</span>
              <span className={`h-2 w-2 rounded-full ${dotClass}`} />
              <span className="text-xs">{statusLabel}</span>
            </div>
            <div className="text-xs text-[hsl(var(--muted-foreground))]">
              端口：{app.app_port} → {app.host_port}
            </div>
            <div className="text-xs text-[hsl(var(--muted-foreground))]">
              访问状态：
              {serviceUrl ? (
                <span className={`ml-1 ${probeDisplay.textClass}`}>
                  {probeDisplay.label}
                </span>
              ) : (
                <span className="ml-1">尚未发布</span>
              )}
            </div>
            <div className="text-xs text-[hsl(var(--muted-foreground))]">
              发布时间：{formatPublishTime(app.created_at)}
            </div>
          </div>

          {serviceUrl && probeDisplay.reachable ? (
            <div className="min-h-[400px] overflow-hidden rounded-lg border border-[hsl(var(--border))]">
              <iframe
                src={serviceUrl}
                title="发布服务预览"
                className="h-full w-full border-none"
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

// ── Service Panel ──────────────────────────────────────────────────────────

interface ServiceEntry {
  sessionId: string
  sessionTitle: string
  typeLabel: string
  containerPort: number
  hostPort: number
  taskId: string | null
}

function accessUrl(hostPort: number): string {
  const hostname = window.location.hostname || "localhost"
  return `http://${hostname}:${hostPort}`
}

const PROBE_INTERVAL = 12_000
const PROBE_TIMEOUT = 3_000

interface ProbeResult {
  portOpen: boolean
  statusCode: number | null
}

function getProbeDisplay(probe: ProbeResult | undefined) {
  const portOpen = probe?.portOpen ?? false
  const statusCode = probe?.statusCode ?? null
  if (!portOpen) {
    return {
      reachable: false,
      dotClass: "bg-[hsl(var(--muted-foreground))]/40",
      textClass: "text-[hsl(var(--muted-foreground))]",
      label: "不可达",
      shortLabel: "",
    }
  }
  if (statusCode === 200) {
    return {
      reachable: true,
      dotClass: "bg-emerald-500",
      textClass: "text-emerald-600 dark:text-emerald-400",
      label: "正常（200）",
      shortLabel: "200",
    }
  }
  if (statusCode != null) {
    return {
      reachable: true,
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
      label: `异常（${statusCode}）`,
      shortLabel: String(statusCode),
    }
  }
  return {
    reachable: true,
    dotClass: "bg-sky-500",
    textClass: "text-sky-600 dark:text-sky-400",
    label: "端口开启",
    shortLabel: "开启",
  }
}

async function probePort(url: string): Promise<ProbeResult> {
  if (!url) {
    return { portOpen: false, statusCode: null }
  }
  const target = `${url.replace(/\/$/, "")}/`
  // Try cors GET first for status code
  try {
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), PROBE_TIMEOUT)
    const resp = await fetch(target, { method: "GET", mode: "cors", cache: "no-store", credentials: "omit", signal: ctrl.signal })
    window.clearTimeout(timer)
    if (resp.status !== 200) {
      const responseText = await resp.text().catch(() => "")
      if (!responseText.trim()) {
        return { portOpen: false, statusCode: resp.status }
      }
    }
    return { portOpen: true, statusCode: resp.status }
  } catch { /* fall through */ }
  // Fallback: no-cors (can detect open but no status)
  try {
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), PROBE_TIMEOUT)
    await fetch(target, { method: "GET", mode: "no-cors", cache: "no-store", credentials: "omit", signal: ctrl.signal })
    window.clearTimeout(timer)
    return { portOpen: true, statusCode: null }
  } catch {
    return { portOpen: false, statusCode: null }
  }
}

function usePortProbe(url: string) {
  return useQuery({
    queryKey: ["port-probe", url],
    queryFn: () => probePort(url),
    refetchInterval: PROBE_INTERVAL,
    retry: false,
  })
}

function ServicePanel({ projectId }: { projectId: string }) {
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const [selectedService, setSelectedService] = useState<ServiceEntry | null>(null)

  const agentConfigsQuery = useQuery({
    queryKey: ["factory-v2", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const serviceLabelMap = useMemo(
    () => Object.fromEntries((agentConfigsQuery.data ?? []).map((c) => [c.agent_key, c.alias])),
    [agentConfigsQuery.data],
  )

  const sessionsQuery = useQuery({
    queryKey: ["factory-v2", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const factorySessions = sessionsQuery.data ?? []
  const sessionIds = factorySessions.map((s) => s.session_id)

  // Fetch session details (ports) + background tasks for all sessions
  const servicesQuery = useQuery({
    queryKey: ["factory-v2", "all-services", projectId, sessionIds.join(",")],
    queryFn: async () => {
      const results = await Promise.all(
        factorySessions.map(async (fs) => {
          try {
            const [detail, tasks] = await Promise.all([
              sessionsApi.getSession(fs.session_id),
              sessionsApi.listBackgroundTasks(fs.session_id),
            ])
            return { factorySession: fs, detail, tasks }
          } catch {
            return null
          }
        }),
      )
      return results.filter(Boolean) as Array<{
        factorySession: FactoryV2Session
        detail: Awaited<ReturnType<typeof sessionsApi.getSession>>
        tasks: Awaited<ReturnType<typeof sessionsApi.listBackgroundTasks>>
      }>
    },
    enabled: sessionIds.length > 0,
    refetchInterval: 15_000,
  })

  // Build flat service list
  const services: ServiceEntry[] = (servicesQuery.data ?? []).flatMap(({ factorySession: fs, detail, tasks }) => {
    const ports = detail.ports ?? []
    if (ports.length === 0) return []
    const storeSession = allStoreSessions.find((s) => s.id === fs.session_id)
    const typeLabel = serviceLabelMap[fs.session_type] ?? fs.session_type
    const title = storeSession?.intent && storeSession.intent !== typeLabel
      ? storeSession.intent
      : fs.label || typeLabel || "对话"
    const runningTasks = tasks.filter((t) => t.status === "running" || t.status === "done" || t.status === "succeeded")
    return ports.map((port) => {
      const matchedTask = runningTasks.find((t) => t.command?.includes(String(port.container_port)))
      return {
        sessionId: fs.session_id,
        sessionTitle: title,
        typeLabel,
        containerPort: port.container_port,
        hostPort: port.host_port,
        taskId: matchedTask?.id ?? null,
      }
    })
  })

  // Auto-select first service
  const active = selectedService
    ? services.find((s) => s.sessionId === selectedService.sessionId && s.hostPort === selectedService.hostPort) ?? services[0] ?? null
    : services[0] ?? null

  // Group by session
  const sessionGroups = useMemo(() => {
    const map = new Map<string, { sessionId: string; title: string; typeLabel: string; solutionId: string; services: ServiceEntry[] }>()
    for (const svc of services) {
      let group = map.get(svc.sessionId)
      if (!group) {
        const fs = factorySessions.find((f) => f.session_id === svc.sessionId)
        group = { sessionId: svc.sessionId, title: svc.sessionTitle, typeLabel: svc.typeLabel, solutionId: fs?.solution_id ?? "", services: [] }
        map.set(svc.sessionId, group)
      }
      group.services.push(svc)
    }
    return [...map.values()]
  }, [services, factorySessions])

  return (
    <div className="grid h-full grid-cols-[280px_1fr] gap-3">
      {/* Left: service cards grouped by session */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3.5 py-2.5">
          <h3 className="text-[13px] font-extrabold">服务</h3>
          <button
            type="button"
            className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="刷新"
            onClick={() => void servicesQuery.refetch()}
          >
            <RefreshCw size={12} className={servicesQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="overflow-y-auto p-3">
          {servicesQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={14} className="animate-spin" />
              加载中...
            </div>
          ) : services.length === 0 ? (
            <p className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              暂无服务。在代码开发对话中启动应用后会出现在这里。
            </p>
          ) : (
            <div className="grid gap-4">
              {sessionGroups.map((group) => (
                <ServiceSessionGroup
                  key={group.sessionId}
                  group={group}
                  active={active}
                  onSelect={setSelectedService}
                  onGoToChat={() => {
                    const url = group.solutionId
                      ? `/sol/${group.solutionId}/sess/${group.sessionId}`
                      : `/chat/${group.sessionId}`
                    window.open(url, "_blank", "noopener,noreferrer")
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right: preview / logs */}
      <ServiceDetailPanel key={active ? `${active.sessionId}:${active.hostPort}` : "__none"} active={active} />
    </div>
  )
}

// ── Service: session group (left sidebar) ──────────────────────────────────

function ServiceSessionGroup({
  group,
  active,
  onSelect,
  onGoToChat,
}: {
  group: { sessionId: string; title: string; typeLabel: string; solutionId: string; services: ServiceEntry[] }
  active: ServiceEntry | null
  onSelect: (svc: ServiceEntry) => void
  onGoToChat: () => void
}) {
  const [showClosed, setShowClosed] = useState(false)

  // Probe each port in this group
  const probes = new Map<number, ReturnType<typeof usePortProbe>>()
  for (const svc of group.services) {
    probes.set(svc.hostPort, usePortProbe(accessUrl(svc.hostPort)))
  }

  const openPorts: ServiceEntry[] = []
  const closedPorts: ServiceEntry[] = []
  for (const svc of group.services) {
    if (getProbeDisplay(probes.get(svc.hostPort)?.data).reachable) openPorts.push(svc)
    else closedPorts.push(svc)
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="truncate text-xs font-bold">{group.title}</span>
        <span className="shrink-0 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {group.typeLabel}
        </span>
        <button
          type="button"
          className="ml-auto grid h-5 w-5 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="打开对话"
          onClick={onGoToChat}
        >
          <MessageSquare size={11} />
        </button>
      </div>
      <div className="grid gap-1.5">
        {openPorts.map((svc) => (
          <ServicePortRow
            key={svc.hostPort}
            svc={svc}
            probe={probes.get(svc.hostPort)!}
            isActive={active?.sessionId === svc.sessionId && active?.hostPort === svc.hostPort}
            onSelect={onSelect}
          />
        ))}
        {closedPorts.length > 0 ? (
          <>
            <button
              type="button"
              className="flex items-center gap-1 px-1 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              onClick={() => setShowClosed((v) => !v)}
            >
              <ChevronRight size={11} className={`transition-transform ${showClosed ? "rotate-90" : ""}`} />
              未开启 ({closedPorts.length})
            </button>
            {showClosed
              ? closedPorts.map((svc) => (
                  <ServicePortRow
                    key={svc.hostPort}
                    svc={svc}
                    probe={probes.get(svc.hostPort)!}
                    isActive={active?.sessionId === svc.sessionId && active?.hostPort === svc.hostPort}
                    onSelect={onSelect}
                  />
                ))
              : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function ServicePortRow({
  svc,
  probe,
  isActive,
  onSelect,
}: {
  svc: ServiceEntry
  probe: ReturnType<typeof usePortProbe>
  isActive: boolean
  onSelect: (svc: ServiceEntry) => void
}) {
  const url = accessUrl(svc.hostPort)
  const probeDisplay = getProbeDisplay(probe.data)

  return (
    <div
      className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left ${
        isActive
          ? "border-[hsl(var(--primary))]/35 bg-[hsl(var(--primary))]/5"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))]/20"
      }`}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2"
        onClick={() => onSelect(svc)}
      >
        {/* Status dot */}
        {probe.isLoading ? (
          <Loader2 size={10} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
        ) : (
          <span className={`h-2 w-2 shrink-0 rounded-full ${probeDisplay.dotClass}`} />
        )}
        <span className="truncate font-mono text-xs">:{svc.containerPort} → :{svc.hostPort}</span>
        {/* Status badge */}
        {!probe.isLoading && probeDisplay.shortLabel ? (
          <span className={`shrink-0 text-[10px] ${probeDisplay.textClass}`}>
            {probeDisplay.shortLabel}
          </span>
        ) : null}
      </button>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="grid h-6 w-6 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        title="新窗口打开"
      >
        <ArrowUpRight size={13} />
      </a>
    </div>
  )
}

// ── Service: detail panel (right side) ─────────────────────────────────────

function ServiceDetailPanel({ active }: { active: ServiceEntry | null }) {
  const [tab, setTab] = useState<"preview" | "log">("preview")
  const hasLog = active?.taskId != null



  if (!active) {
    return (
      <div className="grid place-items-center overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-xs text-[hsl(var(--muted-foreground))]">
        选择左侧服务查看预览
      </div>
    )
  }

  const url = accessUrl(active.hostPort)

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      {/* Header: tab bar */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3">
        <div className="flex">
          <button
            type="button"
            onClick={() => setTab("preview")}
            className={`relative px-3 py-2 text-xs font-medium transition-colors ${
              tab === "preview" ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            预览
            {tab === "preview" ? <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[hsl(var(--primary))]" /> : null}
          </button>
          {hasLog ? (
            <button
              type="button"
              onClick={() => setTab("log")}
              className={`relative px-3 py-2 text-xs font-medium transition-colors ${
                tab === "log" ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              日志
              {tab === "log" ? <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[hsl(var(--primary))]" /> : null}
            </button>
          ) : null}
        </div>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="新窗口打开"
        >
          <ArrowUpRight size={14} />
        </a>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1">
        {tab === "preview" ? (
          <iframe
            key={url}
            src={url}
            title="服务预览"
            className="h-full w-full border-none"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        ) : hasLog ? (
          <ServiceLog sessionId={active.sessionId} taskId={active.taskId!} />
        ) : null}
      </div>
    </div>
  )
}

function ServiceLog({ sessionId, taskId }: { sessionId: string; taskId: string }) {
  const logQuery = useQuery({
    queryKey: ["factory-v2", "service-log", sessionId, taskId],
    queryFn: () => sessionsApi.getBackgroundTask(sessionId, taskId, 200),
    refetchInterval: 5_000,
  })

  const lines = logQuery.data?.output_preview ?? logQuery.data?.output?.split("\n") ?? []

  return (
    <pre className="h-full overflow-auto bg-[#101827] p-3.5 font-mono text-xs leading-[1.65] text-blue-100">
      <code>
        {logQuery.isLoading
          ? "加载日志中..."
          : lines.length > 0
            ? lines.join("\n")
            : "(暂无输出)"}
      </code>
    </pre>
  )
}
