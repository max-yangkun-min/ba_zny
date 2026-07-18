import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "@/components/layout/CenterPanel"
import { RightPanel, type ExtraTab } from "@/components/layout/RightPanel"
import { AgentBoardHeader } from "@/components/layout/AgentBoardHeader"
import { HeaderActions } from "@/components/layout/HeaderActions"
import { VersionBadge } from "@/components/layout/VersionBadge"
import { prependProjectContextToMessage } from "@/lib/project-message-context"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { ProjectChangesPanel } from "@/components/agent-board/ProjectChangesPanel"
import { useMediaQuery } from "@/hooks/use-media-query"
import {
  apiFetchResponse,
  sessionsApi,
  useAuthStore,
  useChatStore,
  useConnectionStore,
  useSessionStore,
  type MessageContent,
  resolveTextPreviewType,
  buildBinaryPreviewTarget,
  isOfficePdfPreviewable,
  getAuthedUrl,
  type PreviewTarget,
} from "@blade-hq/agent-kit/react"
import type { PublishedApp } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query"
import { AgentConfigModal } from "@/components/agent-board/AgentConfigModal"
import { ReadOnlyPreview } from "@/components/preview/ReadOnlyPreview"
import {
  ArrowLeft,
  ArrowRightLeft,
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
  MonitorDot,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  Rocket,
  Save,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute, useSearch } from "wouter"
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/ai-elements/file-tree"
import {
  fetchDirEntries,
  fetchProjectFile,
  fetchSessionDirEntries,
  fetchSessionFile,
  saveSessionFile,
  syncProjectRepo,
  type AgentBoardDirEntry,
} from "./agent-board-api"
import { projectRefetchInterval, shouldRefetchProjectOnCodeTab } from "./project-refresh"

// ── Types & API ────────────────────────────────────────────────────────────

const API = "/api/agent-board"
const PROJECT_BRIDGE_KEY_PREFIX = "agent-board-project-session-init"

interface AgentBoardProject {
  id: number
  name: string
  description: string
  dir_path: string
  code_source: "gitea" | "local_git"
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
}

interface AgentBoardSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

interface AgentBoardBoardTask {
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
  session_intent?: string
  created_at: string
  updated_at: string
}
interface AgentBoardGitChange {
  path: string
  index_status: string
  worktree_status: string
  status: "modified" | "staged" | "untracked"
}

interface AgentBoardGitStatus {
  is_git: boolean
  has_project_repo: boolean
  project_repo: string
  branch: string
  remote_url: string
  changes: AgentBoardGitChange[]
}

const BIZ_ROLE_DISPLAY_NAME: Record<string, string> = {
  default: "开发智能体",
}

function displayBizRole(bizRoleId: string): string {
  return BIZ_ROLE_DISPLAY_NAME[bizRoleId] ?? bizRoleId
}

async function fetchProject(id: string): Promise<AgentBoardProject> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`)
  if (!resp.ok) throw new Error("Failed to load project")
  return resp.json()
}

async function migrateProjectSource(projectId: string): Promise<{ message: string }> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/migrate-to-local-git`, {
    method: "POST",
  })
  const payload = await resp.json().catch(() => null)
  if (!resp.ok) {
    const detail = payload?.detail
    throw new Error(
      typeof detail === "string"
        ? detail
        : detail?.message || "迁移失败，请检查原代码库连接后重试",
    )
  }
  return payload
}

async function fetchProjectSessions(projectId: string): Promise<AgentBoardSession[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchBoardTasks(projectId: string): Promise<AgentBoardBoardTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}


async function updateBoardTask(projectId: string, taskId: number, payload: Record<string, unknown>): Promise<AgentBoardBoardTask> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update board task")
  return resp.json()
}


async function fetchProjectPublishedApps(projectId: string): Promise<PublishedApp[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/published-apps`)
  if (!resp.ok) return []
  const data: { items: PublishedApp[] } = await resp.json()
  return data.items
}

async function registerSession(
  projectId: string,
  payload: { session_id: string; session_type: string; label: string; solution_id: string; biz_role_id: string },
): Promise<AgentBoardSession> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to register session")
  return resp.json()
}

function isManagerConversationSession(session: AgentBoardSession) {
  return !isWorkerTaskSession(session)
}

function isWorkerTaskSession(session: AgentBoardSession) {
  return session.session_type === "agent_board_task"
}

function sortDirEntries(entries: AgentBoardDirEntry[]) {
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
    return a.name.localeCompare(b.name, "zh-CN")
  })
}

async function saveProjectFile(projectId: string, filePath: string, content: string): Promise<void> {
  const resp = await fetch(`/api/agent-board/projects/${projectId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  })
  if (!resp.ok) throw new Error("Failed to save file")
}

async function fetchGitStatus(projectId: string): Promise<AgentBoardGitStatus> {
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

// ── Agent config (from DB) ─────────────────────────────────────────────────

interface AgentBoardAgentConfig {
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

async function fetchAgentConfigs(projectId: string): Promise<AgentBoardAgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

// ── Tab definitions ────────────────────────────────────────────────────────

type TabKey = "chat" | "board" | "code" | "git" | "publish"

const TAB_KEYS = new Set<string>(["chat", "board", "code", "git", "publish"])

const TABS: { key: TabKey; label: string; icon: typeof Bot }[] = [
  { key: "chat", label: "对话", icon: Bot },
  { key: "board", label: "看板", icon: LayoutGrid },
  { key: "code", label: "代码", icon: Code2 },
  { key: "git", label: "Git", icon: GitBranch },
  { key: "publish", label: "发布", icon: Rocket },
]

const CANONICAL_PROJECT_TAB_ORDER: TabKey[] = ["chat", "board", "git", "code", "publish"]

function getProjectTabPath(projectId: string, tab: TabKey) {
  if (tab === "chat") return `/p/${projectId}/chat`
  if (tab === "board") return `/p/${projectId}/tasks`
  if (tab === "code") return `/p/${projectId}/files`
  if (tab === "git") return `/p/${projectId}/changes`
  return `/p/${projectId}/publish`
}

function getProjectDisplayName(project: AgentBoardProject | null | undefined) {
  const rawName = project?.name?.trim()
  if (!rawName) return "加载中..."
  const head = rawName.split(/[：:]/)[0]?.trim() || rawName
  const cleaned = head
    .replace(/[-_]?UI[-_]?\d+/i, "")
    .replace(/[：:\-_\s]+$/g, "")
    .trim()
  return cleaned || head
}

function getProjectPathDisplayName(fallbackPath: string) {
  return fallbackPath.split("/").filter(Boolean).at(-1) || fallbackPath
}

function ProjectMigrationGate({
  project,
  isPending,
  error,
  onBack,
  onMigrate,
}: {
  project: AgentBoardProject
  isPending: boolean
  error: Error | null
  onBack: () => void
  onMigrate: () => void
}) {
  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="flex h-[60px] shrink-0 items-center border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          <ArrowLeft size={15} />
          返回软件工厂
        </button>
      </header>
      <main className="grid min-h-0 flex-1 place-items-center p-6">
        <section className="w-full max-w-[620px] rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8 shadow-sm">
          <span className="grid h-11 w-11 place-items-center rounded-xl bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d]">
            <ArrowRightLeft size={21} />
          </span>
          <h1 className="mt-5 text-2xl font-semibold">迁移到本地代码库</h1>
          <p className="mt-3 text-base leading-7 text-[hsl(var(--muted-foreground))]">
            「{project.name}」仍在使用原 Gitea 代码库。完成迁移前，项目聊天、任务和代码操作将暂停，避免智能体读取错误的代码源。
          </p>
          <div className="mt-5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-4 py-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
            迁移前检查 → 镜像仓库 → 校验代码 → 切换代码源 → 更新工作目录 → 完成
          </div>
          {error ? (
            <p className="mt-4 text-sm text-[hsl(var(--destructive))]">{error.message}</p>
          ) : null}
          <div className="mt-7 flex justify-end gap-3">
            <button
              type="button"
              onClick={onBack}
              disabled={isPending}
              className="h-11 rounded-lg border border-[hsl(var(--border))] px-5 text-base font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] disabled:opacity-50"
            >
              稍后处理
            </button>
            <button
              type="button"
              onClick={onMigrate}
              disabled={isPending}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[#5b5bd6] px-6 text-base font-semibold text-white hover:bg-[#4f4fc7] disabled:opacity-60"
            >
              {isPending ? <Loader2 size={17} className="animate-spin" /> : <ArrowRightLeft size={17} />}
              {isPending ? "迁移中..." : "开始迁移"}
            </button>
          </div>
        </section>
      </main>
    </div>
  )
}

// ── Main component ─────────────────────────────────────────────────────────

export function AgentBoardProjectPage() {
  const [, paramsProjectTask] = useRoute("/p/:projectId/tasks/:taskId")
  const [, paramsProjectTasks] = useRoute("/p/:projectId/tasks")
  const [, paramsProjectChatSession] = useRoute("/p/:projectId/chat/:sessionId")
  const [, paramsProjectChat] = useRoute("/p/:projectId/chat")
  const [, paramsProjectChange] = useRoute("/p/:projectId/changes/:changeId")
  const [, paramsProjectChanges] = useRoute("/p/:projectId/changes")
  const [, paramsProjectFiles] = useRoute("/p/:projectId/files")
  const [, paramsProjectPublish] = useRoute("/p/:projectId/publish")
  const [, paramsWithSession] = useRoute("/agent-board/:projectId/chat/:sessionId")
  const [, paramsWithTab] = useRoute("/agent-board/:projectId/:tab")
  const [, paramsBase] = useRoute("/agent-board/:projectId")
  const [, navigate] = useLocation()
  const search = useSearch()
  const projectId =
    paramsProjectTask?.projectId ??
    paramsProjectTasks?.projectId ??
    paramsProjectChatSession?.projectId ??
    paramsProjectChat?.projectId ??
    paramsProjectChange?.projectId ??
    paramsProjectChanges?.projectId ??
    paramsProjectFiles?.projectId ??
    paramsProjectPublish?.projectId ??
    paramsWithSession?.projectId ??
    paramsWithTab?.projectId ??
    paramsBase?.projectId ??
    ""
  const rawTab = paramsProjectTask || paramsProjectTasks
    ? "board"
    : paramsProjectChatSession || paramsProjectChat
      ? "chat"
      : paramsProjectChange || paramsProjectChanges
        ? "git"
        : paramsProjectFiles
          ? "code"
          : paramsProjectPublish
            ? "publish"
            : paramsWithSession
              ? "chat"
              : paramsWithTab?.tab === "service" || paramsWithTab?.tab === "services"
                ? "publish"
                : (paramsWithTab?.tab ?? "")
  const activeTab: TabKey = TAB_KEYS.has(rawTab) ? (rawTab as TabKey) : "chat"
  const urlSessionId = paramsProjectChatSession?.sessionId ?? paramsWithSession?.sessionId ?? null
  const routeTaskId = paramsProjectTask?.taskId ? Number(paramsProjectTask.taskId) : null
  const routeChangeId = paramsProjectChange?.changeId ? Number(paramsProjectChange.changeId) : null
  const searchParams = new URLSearchParams(search)
  const initialBoardView = searchParams.get("view") === "list" ? "list" : "board"
  const chatFocus = searchParams.get("focus") === "start" ? "start" : null
  const chatTurnId = searchParams.get("turn") || null
  const isCanonicalProjectRoute = Boolean(
    paramsProjectTask ||
      paramsProjectTasks ||
      paramsProjectChatSession ||
      paramsProjectChat ||
      paramsProjectChange ||
      paramsProjectChanges ||
      paramsProjectFiles ||
      paramsProjectPublish,
  )

  const projectQuery = useQuery({
    queryKey: ["agent-board", "project", projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
    refetchInterval: (query) =>
      projectRefetchInterval({
        activeTab,
        hasRepo: Boolean(query.state.data),
      }),
  })

  const project = projectQuery.data
  const projectHasRepo = Boolean(project)

  useEffect(() => {
    if (!projectId || !shouldRefetchProjectOnCodeTab({ activeTab, hasRepo: projectHasRepo })) {
      return
    }
    void projectQuery.refetch()
  }, [activeTab, projectHasRepo, projectId, projectQuery.refetch])

  const headerGitQuery = useQuery({
    queryKey: ["agent-board", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
    staleTime: 30_000,
  })
  const headerGit = headerGitQuery.data
  const [showAgentSettings, setShowAgentSettings] = useState(false)
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const queryClient = useQueryClient()
  const migrationMutation = useMutation({
    mutationFn: () => migrateProjectSource(projectId),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["agent-board", "project", projectId] }),
        queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] }),
      ])
    },
  })

  if (!project) {
    return (
      <div className="grid h-screen place-items-center bg-[hsl(var(--background))] text-sm text-[hsl(var(--muted-foreground))]">
        {projectQuery.isError ? "项目加载失败" : "正在加载项目..."}
      </div>
    )
  }

  if (project.code_source === "gitea") {
    return (
      <ProjectMigrationGate
        project={project}
        isPending={migrationMutation.isPending}
        error={migrationMutation.error}
        onBack={() => navigate("/projects")}
        onMigrate={() => migrationMutation.mutate()}
      />
    )
  }

  if (isCanonicalProjectRoute) {
    const canonicalTabs = CANONICAL_PROJECT_TAB_ORDER.map((key) => TABS.find((tab) => tab.key === key))
      .filter((tab): tab is (typeof TABS)[number] => Boolean(tab))
    return (
      <div className="flex h-screen overflow-hidden bg-[hsl(var(--card))] text-[hsl(var(--foreground))]">
        <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-[hsl(var(--card))]">
          <div className="flex min-h-[60px] shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-[hsl(var(--border))] px-3 py-2 sm:px-5 lg:flex-nowrap">
            <div className="order-1 flex min-w-0 shrink-0 items-center gap-2.5">
              <button
                type="button"
                className="shrink-0 rounded-md p-1 transition-opacity hover:opacity-80"
                onClick={() => navigate("/projects")}
                title="返回软件工厂"
              >
                <img src="/images/logo.png" alt="Blade AI" className="h-7" />
              </button>
              <div className="min-w-0 leading-none">
                <div className="text-sm font-semibold leading-4">软件工厂</div>
                <VersionBadge className="mt-0.5 block" />
              </div>
            </div>
            <h1 className="order-2 min-w-0 flex-1 truncate text-center text-[16px] font-semibold leading-tight sm:text-[17px] lg:max-w-[30vw]">
              {project ? getProjectDisplayName(project) : "加载中..."}
            </h1>
            <nav className="order-4 -mx-1 flex w-full min-w-0 items-center gap-1 overflow-x-auto px-1 pb-1 lg:order-3 lg:mx-0 lg:w-auto lg:max-w-[48vw] lg:px-0 lg:pb-0">
              {canonicalTabs.map((tab) => {
                const Icon = tab.icon
                const isActive = activeTab === tab.key
                const label = tab.key === "board"
                  ? "任务进度"
                  : tab.key === "git"
                    ? "代码变更"
                    : tab.key === "code"
                      ? "项目文件"
                      : tab.key === "publish"
                        ? "预览与发布"
                        : tab.label
                const compactLabel = tab.key === "board"
                  ? "任务"
                  : tab.key === "git"
                    ? "变更"
                    : tab.key === "code"
                      ? "文件"
                      : tab.key === "publish"
                        ? "发布"
                        : tab.label
                return (
                  <button
                    key={tab.key}
                    type="button"
                    className={`flex h-[30px] shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs transition-colors ${
                      isActive
                        ? tab.key === "publish"
                          ? "bg-[#18181b] font-medium text-white"
                          : "border border-[#dcdcfb] bg-[#f5f5ff] font-medium text-[#5b5bd6]"
                        : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                    }`}
                    onClick={() => navigate(getProjectTabPath(projectId, tab.key))}
                  >
                    <Icon size={13} />
                    <span className="hidden xl:inline">{label}</span>
                    <span className="xl:hidden">{compactLabel}</span>
                  </button>
                )
              })}
            </nav>
            <div className="order-3 ml-auto flex shrink-0 items-center gap-2 lg:order-4">
              <a
                href={`/p/${projectId}/agent_monitor`}
                target="_blank"
                rel="noreferrer"
                className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                title="文件写入监控"
              >
                <MonitorDot size={14} />
              </a>
              <HeaderActions
                avatarUrl={user?.avatar_url}
                displayName={user?.display_name || user?.username}
                onLogout={logout}
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {activeTab === "chat" ? (
              <ChatPanel
                projectId={projectId}
                project={project ?? null}
                urlSessionId={urlSessionId}
                focus={chatFocus}
                targetTurnId={chatTurnId}
                onSessionChange={(sid, options) =>
                  navigate(`/p/${projectId}/chat/${sid}${options?.focus === "start" ? "?focus=start" : ""}`)
                }
              />
            ) : null}
            {activeTab === "board" ? (
              <AgentBoardPanel
                projectId={projectId}
                project={project ?? null}
                initialTaskId={routeTaskId}
                initialView={initialBoardView}
                routeBase={`/p/${projectId}/tasks`}
                surface="embedded"
              />
            ) : null}
            {activeTab === "code" ? <CodePanel project={project ?? null} /> : null}
            {activeTab === "git" ? (
              <ProjectChangesPanel
                project={project ?? null}
                initialChangeId={routeChangeId}
                viewMode={paramsProjectChange ? "review" : "list"}
              />
            ) : null}
            {activeTab === "publish" ? <PublishPanel projectId={projectId} /> : null}
          </div>

          {showAgentSettings ? (
            <AgentConfigModal projectId={projectId} onClose={() => setShowAgentSettings(false)} />
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <AgentBoardHeader />

      {/* Context bar */}
      <div className="flex items-center justify-between gap-4 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-1.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            className="shrink-0 rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            onClick={() => navigate("/projects")}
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
              本地 Git 已就绪
            </span>
          ) : null}
          <a
            href={`/p/${projectId}/agent_monitor`}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="文件写入监控"
          >
            <MonitorDot size={14} />
          </a>
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            onLogout={logout}
          />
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
              onClick={() => navigate(getProjectTabPath(projectId, tab.key))}
            >
              <Icon size={15} />
              {tab.label}
            </button>
          )
        })}
      </nav>

      {/* Tab content */}
      <div className={`min-h-0 flex-1 overflow-hidden bg-[hsl(var(--muted))]/50 ${activeTab === "code" ? "p-0" : "p-3"}`}>
        {activeTab === "chat" ? (
          <ChatPanel
            projectId={projectId}
            project={project ?? null}
            urlSessionId={urlSessionId}
            focus={chatFocus}
            targetTurnId={chatTurnId}
            onSessionChange={(sid, options) =>
              navigate(`/p/${projectId}/chat/${sid}${options?.focus === "start" ? "?focus=start" : ""}`)
            }
          />
        ) : null}
        {activeTab === "board" ? (
          <AgentBoardPanel
            projectId={projectId}
            project={project ?? null}
            initialTaskId={routeTaskId}
            initialView={initialBoardView}
            routeBase={`/p/${projectId}/tasks`}
          />
        ) : null}
        {activeTab === "code" ? <CodePanel project={project ?? null} /> : null}
        {activeTab === "git" ? <GitPanel project={project ?? null} /> : null}
        {activeTab === "publish" ? <PublishPanel projectId={projectId} /> : null}
      </div>

      {showAgentSettings ? (
        <AgentConfigModal projectId={projectId} onClose={() => setShowAgentSettings(false)} />
      ) : null}
    </div>
  )
}

// ── Chat Panel ─────────────────────────────────────────────────────────────

function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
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

function ChatPanel({
  projectId,
  project,
  urlSessionId,
  focus,
  targetTurnId,
  onSessionChange,
}: {
  projectId: string
  project: AgentBoardProject | null
  urlSessionId: string | null
  focus: "start" | null
  targetTurnId: string | null
  onSessionChange: (sessionId: string, options?: { focus?: "start" }) => void
}) {
  const queryClient = useQueryClient()
  const registerCreatedSession = useSessionStore((s) => s.registerCreatedSession)
  const [activeSessionId, setActiveSessionIdRaw] = useState<string | null>(urlSessionId)
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(true)
  const activeSessionItemRef = useRef<HTMLDivElement | null>(null)
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const effectiveShowLeftPanel = showLeftPanel && !isCompactScreen
  const effectiveShowRightPanel = showRightPanel && !isCompactScreen
  const compactShowingRightPanel = isCompactScreen && showRightPanel
  useEffect(() => {
    if (urlSessionId) {
      setActiveSessionIdRaw(urlSessionId)
    }
  }, [urlSessionId])
  useEffect(() => {
    if (isCompactScreen) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
      return
    }
    setShowLeftPanel(true)
    setShowRightPanel(true)
  }, [isCompactScreen])
  const setActiveSessionId = useCallback(
    (sid: string | null, options?: { focus?: "start" }) => {
      setActiveSessionIdRaw(sid)
      if (sid) {
        onSessionChange(sid, options)
      }
    },
    [onSessionChange],
  )
  const [creatingType, setCreatingType] = useState<string | null>(null)

  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const boardTasksQuery = useQuery({
    queryKey: ["agent-board", "board-tasks", projectId],
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
  })

  const boardTasks = boardTasksQuery.data ?? []
  const taskBySessionId = useMemo(
    () =>
      Object.fromEntries(
        boardTasks
          .filter((item): item is AgentBoardBoardTask & { session_id: string } => Boolean(item.session_id))
          .map((item) => [item.session_id, item]),
      ),
    [boardTasks],
  )
  const sessions = useMemo(() => {
    const allSessions = sessionsQuery.data ?? []
    const managerSessions = allSessions.filter(isManagerConversationSession)
    const linkedWorkerSession = allSessions.find(
      (session) => session.session_id === urlSessionId && isWorkerTaskSession(session),
    )
    if (!linkedWorkerSession) return managerSessions
    return [linkedWorkerSession, ...managerSessions]
  }, [sessionsQuery.data, urlSessionId])
  const activeSession = sessions.find((s) => s.session_id === activeSessionId) ?? sessions[0] ?? null
  useEffect(() => {
    if (!activeSession) return
    setActiveSession(activeSession.session_id)
  }, [activeSession, setActiveSession])
  useEffect(() => {
    if (!activeSession || activeSession.session_id !== activeSessionId || !effectiveShowLeftPanel) return
    const frame = window.requestAnimationFrame(() => {
      activeSessionItemRef.current?.scrollIntoView({ block: "nearest" })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeSession, activeSessionId, effectiveShowLeftPanel])
  // Read session intents from session store (auto-generated titles)
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const getSessionTitle = useCallback(
    (factorySession: AgentBoardSession) => {
      if (isWorkerTaskSession(factorySession)) {
        const task = taskBySessionId[factorySession.session_id]
        return task?.session_intent?.trim() || task?.title || factorySession.label || "卡片后台对话"
      }
      const storeSession = allStoreSessions.find((s) => s.id === factorySession.session_id)
      const intent = storeSession?.intent
      const typeLabel = displayBizRole(factorySession.biz_role_id)
      if (intent && intent !== typeLabel) return intent
      return factorySession.label || typeLabel
    },
    [allStoreSessions, taskBySessionId],
  )

  const createConversation = useCallback(
    async () => {
      const solutionId = "app-dev"
      const bizRoleId = "default"
      setCreatingType(bizRoleId)
      try {
        const resp = await apiFetchResponse("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intent: "",
            solution_id: solutionId,
            biz_role_id: bizRoleId,
          }),
        })
        if (!resp.ok) throw new Error("创建会话失败")
        const { session_id: sessionId } = (await resp.json()) as { session_id: string }
        const now = new Date().toISOString()
        registerCreatedSession({
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: solutionId,
          biz_role_id: bizRoleId,
          is_persistent: true,
        })
        await registerSession(projectId, {
          session_id: sessionId,
          session_type: "conversation",
          label: "新对话",
          solution_id: solutionId,
          biz_role_id: bizRoleId,
        })
        queryClient.setQueryData<AgentBoardSession[]>(["agent-board", "sessions", projectId], (prev) => {
          const current = prev ?? []
          const newItem: AgentBoardSession = {
            id: 0,
            project_id: Number(projectId),
            session_id: sessionId,
            session_type: "conversation",
            label: "新对话",
            solution_id: solutionId,
            biz_role_id: bizRoleId,
            created_at: now,
          }
          return [newItem, ...current.filter((s) => s.session_id !== sessionId)]
        })
        stashBridgePayload(sessionId, {})
        setActiveSession(sessionId)
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "sessions", projectId] })
        setActiveSessionId(sessionId)
      } finally {
        setCreatingType(null)
      }
    },
    [
      projectId,
      queryClient,
      registerCreatedSession,
      setActiveSession,
      setActiveSessionId,
    ],
  )

  const removeSession = useCallback(
    async (session: AgentBoardSession) => {
      try {
        const response = await apiFetchResponse(
          `${API}/projects/${projectId}/sessions/${session.session_id}`,
          { method: "DELETE" },
        )
        if (!response.ok) return
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "sessions", projectId] })
        if (activeSessionId === session.session_id) {
          setActiveSessionId(null)
        }
      } catch {
        // Keep the conversation visible when the unlink request fails.
      }
    },
    [activeSessionId, projectId, queryClient, setActiveSessionId],
  )

  const factoryExtraTabs = useMemo<ExtraTab[]>(() => {
    const tabs: ExtraTab[] = []
    if (project) {
      tabs.push({
        id: "board",
        label: "任务进度",
        render: () => (
          <AgentBoardPanel
            projectId={projectId}
            project={project}
            variant="compact"
            routeBase={`/p/${projectId}/tasks`}
          />
        ),
      })
    }
    return tabs
  }, [projectId, project])

  const layoutControls = isCompactScreen ? null : (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        className={`grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${
          showLeftPanel
            ? "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
        }`}
        onClick={() => setShowLeftPanel((v) => !v)}
        title={showLeftPanel ? "隐藏对话列表" : "显示对话列表"}
      >
        {showLeftPanel ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
      </button>
      <button
        type="button"
        className={`grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${
          showRightPanel
            ? "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
        }`}
        onClick={() => setShowRightPanel((v) => !v)}
        title={showRightPanel ? "隐藏侧边面板" : "显示侧边面板"}
      >
        {showRightPanel ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
      </button>
    </div>
  )

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      {isCompactScreen ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0 flex-1">
            <label className="sr-only" htmlFor="project-compact-session-picker">
              选择项目对话
            </label>
            <select
              id="project-compact-session-picker"
              value={activeSession?.session_id ?? ""}
              disabled={sessionsQuery.isLoading || sessions.length === 0}
              onChange={(event) => {
                if (event.target.value) {
                  setActiveSessionId(event.target.value, { focus: "start" })
                }
              }}
              className="h-9 w-full min-w-0 truncate rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-[13px] font-medium text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
            >
              <option value="">
                {sessionsQuery.isLoading ? "加载项目对话中..." : "还没有项目对话"}
              </option>
              {sessions.map((session) => (
                <option key={session.session_id} value={session.session_id}>
                  {getSessionTitle(session)}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-3 text-[13px] font-bold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20 disabled:opacity-60"
            title="新建对话"
            disabled={Boolean(creatingType)}
            onClick={() => void createConversation()}
          >
            {creatingType ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
            新建
          </button>
          <button
            type="button"
            className="inline-flex h-9 shrink-0 items-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-[13px] font-bold text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))] disabled:opacity-60"
            title={compactShowingRightPanel ? "返回对话" : "查看成果"}
            disabled={!activeSession}
            onClick={() => setShowRightPanel((value) => !value)}
          >
            {compactShowingRightPanel ? "对话" : "成果"}
          </button>
        </div>
      ) : null}
      <PanelGroup
        autoSaveId="agent-board-project-shell-v2"
        direction="horizontal"
        className="min-h-0 flex-1 overflow-hidden"
      >
      {effectiveShowLeftPanel ? (
        <>
          <Panel id="project-chat-list" order={1} defaultSize={18} minSize={12} maxSize={24}>
          {/* Session list */}
          <aside className="flex h-full flex-col overflow-hidden border-r border-[hsl(var(--border))] bg-[#fbfbfc]">
            <div className="relative flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-3">
              <div>
                <h3 className="text-[13px] font-extrabold">项目对话</h3>
                <p className="mt-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
                  后台任务在「任务进度」卡片中查看
                </p>
              </div>
              <button
                type="button"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-sm font-extrabold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
                title="新建对话"
                onClick={() => void createConversation()}
              >
                {creatingType ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {sessionsQuery.isLoading ? (
                <p className="px-3.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">加载中...</p>
              ) : sessions.length === 0 ? (
                <p className="px-3.5 py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
                  还没有对话，点击 + 创建
                </p>
              ) : (
                sessions.map((session) => {
                  const isActive = session.session_id === (activeSession?.session_id ?? null)
                  const isWorkerSession = isWorkerTaskSession(session)
                  const typeLabel = isWorkerSession ? "卡片后台" : displayBizRole(session.biz_role_id)
                  const title = getSessionTitle(session)
                  return (
                    <div
                      key={session.session_id}
                      ref={isActive ? activeSessionItemRef : null}
                      className={`group flex items-start border-b border-[hsl(var(--border))] ${
                        isActive ? "bg-[hsl(var(--primary))]/10" : "bg-transparent hover:bg-[hsl(var(--muted))]"
                      }`}
                    >
                      <button
                        type="button"
                        className="min-w-0 flex-1 px-3.5 py-3 text-left"
                        onClick={() => setActiveSessionId(session.session_id, { focus: "start" })}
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
                          {isWorkerSession
                            ? "任务卡片上的后台对话"
                            : new Date(session.created_at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </button>
                      {!isWorkerSession ? (
                        <button
                          type="button"
                          className="mr-2 mt-3 grid h-5 w-5 shrink-0 place-items-center rounded opacity-0 transition-opacity hover:bg-[hsl(var(--muted))] group-hover:opacity-100"
                          title="从项目中移除"
                          onClick={() => void removeSession(session)}
                        >
                          <X size={12} className="text-[hsl(var(--muted-foreground))]" />
                        </button>
                      ) : null}
                    </div>
                  )
                })
              )}
            </div>
          </aside>
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />
        </>
      ) : null}

      <Panel id="project-main-area" order={2} defaultSize={effectiveShowLeftPanel ? 82 : 100} minSize={isCompactScreen ? 70 : 40}>
        <PanelGroup
          autoSaveId="agent-board-project-main-v2"
          direction="horizontal"
          className="h-full overflow-hidden"
        >
          <Panel id="project-session-preview" order={1} defaultSize={effectiveShowRightPanel ? 55 : 100} minSize={isCompactScreen ? 70 : 30}>
          {/* Session preview */}
          {compactShowingRightPanel ? (
            <RightPanel
              extraTabs={factoryExtraTabs}
              showAppDevBoard={false}
              sessionId={activeSession?.session_id ?? null}
            />
          ) : activeSession ? (
            <SessionPreview
              session={activeSession}
              title={getSessionTitle(activeSession)}
              project={project}
              task={taskBySessionId[activeSession.session_id] ?? null}
              onTaskTitleChange={async (taskId, nextTitle) => {
                await updateBoardTask(projectId, taskId, { title: nextTitle })
                void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
              }}
              scrollToStartKey={focus === "start" ? `${activeSession.session_id}:start` : null}
              scrollToEntryKey={targetTurnId}
              onTaskDescriptionChange={async (taskId, nextDescription) => {
                await updateBoardTask(projectId, taskId, { description: nextDescription })
                void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
              }}
              surface="embedded"
              layoutControls={layoutControls}
            />
          ) : (
            <div className="relative grid h-full min-w-0 place-items-center overflow-hidden border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8 text-sm text-[hsl(var(--muted-foreground))]">
              <div className="absolute right-2 top-2">{layoutControls}</div>
              选择或创建一个对话
            </div>
          )}
          </Panel>

          {effectiveShowRightPanel ? (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />
              <Panel id="project-right-panel" order={2} defaultSize={45} minSize={34} maxSize={52}>
                <RightPanel
                  extraTabs={factoryExtraTabs}
                  showAppDevBoard={false}
                  sessionId={activeSession?.session_id ?? null}
                />
              </Panel>
            </>
          ) : null}
        </PanelGroup>
      </Panel>
      </PanelGroup>
    </div>
  )
}

// ── Session Preview (reuses CenterPanel / WorkspaceFilesPanel / AccessUrlPanel) ──

function SessionPreview({
  session,
  title,
  project,
  task,
  onTaskTitleChange,
  onTaskDescriptionChange,
  surface = "card",
  layoutControls,
  scrollToStartKey,
  scrollToEntryKey,
}: {
  session: AgentBoardSession
  title: string
  project: AgentBoardProject | null
  task: AgentBoardBoardTask | null
  onTaskTitleChange: (taskId: number, nextTitle: string) => Promise<void>
  onTaskDescriptionChange: (taskId: number, nextDescription: string) => Promise<void>
  surface?: "card" | "embedded"
  layoutControls?: React.ReactNode
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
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

  const isWorkerSession = isWorkerTaskSession(session)

  useEffect(() => {
    if ((existingMessages?.length ?? 0) > 0) {
      localStorage.removeItem(`factory-session-initializing:${sessionId}`)
    }
  }, [existingMessages?.length, sessionId])

  useEffect(() => {
    setActiveSession(sessionId)
    patchSession(sessionId, { viewer_role: isWorkerSession ? "viewer" : "owner" })
  }, [isWorkerSession, sessionId, setActiveSession, patchSession])

  const ready = activeSessionId === sessionId

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "d") {
        e.preventDefault()
        window.open(`/debug/${sessionId}`, "_blank", "noopener,noreferrer")
      }
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [sessionId])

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

      return prependProjectContextToMessage(content, project, project?.id?.toString())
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
    <div
      className={
        surface === "embedded"
          ? "flex h-full min-w-0 flex-col overflow-hidden border-r border-[hsl(var(--border))] bg-[hsl(var(--card))]"
          : "flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
      }
    >
      {/* Header */}
      <div className="flex h-[38px] items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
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
        <div className="flex items-center gap-1">
          {layoutControls}
        </div>
      </div>

      {/* Chat — override max-w-3xl in MessageList to use full width */}
      <div className="min-h-0 flex-1 overflow-hidden [&_.mx-auto.max-w-3xl]:max-w-6xl">
        {!ready ? (
          <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        ) : (
          <CenterPanel
            onBeforeSend={isWorkerSession ? undefined : onBeforeSend}
            scrollToStartKey={scrollToStartKey}
            scrollToEntryKey={scrollToEntryKey}
            emptyState={<ProjectSessionEmptyState sessionId={sessionId} />}
          />
        )}
      </div>
    </div>
  )
}

function ProjectSessionEmptyState({ sessionId }: { sessionId: string }) {
  const connectionStatus = useConnectionStore((state) => state.status)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const errorMessage = useSessionStore((state) => state.errorMessages[sessionId])
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedAt = Number(localStorage.getItem(`factory-session-initializing:${sessionId}`) || 0)

  useEffect(() => {
    if (!startedAt) return
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt))
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  if (!startedAt) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
        <MessageSquare size={40} strokeWidth={1.5} />
        <span className="text-base font-medium">开始项目对话</span>
        <span className="text-sm opacity-60">在下方输入需求，智能体会继续推进项目</span>
      </div>
    )
  }

  const waitingLong = elapsedMs >= 15_000
  const stage = errorMessage
    ? { title: "初始化未完成", detail: errorMessage }
    : connectionStatus !== "connected"
      ? { title: "正在连接智能体", detail: "正在建立实时连接，请稍候…" }
      : isStreaming
        ? { title: "正在等待模型响应", detail: "智能体已经收到需求，正在准备首个回复…" }
        : { title: "正在创建项目会话", detail: "正在准备工作空间和项目上下文…" }

  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-6 py-20 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-2xl bg-[#2f6df6]/10 text-[#2f6df6]">
        {errorMessage ? <RefreshCw size={20} /> : <Loader2 size={20} className="animate-spin" />}
      </div>
      <h2 className="mt-4 text-base font-semibold text-[hsl(var(--foreground))]">{stage.title}</h2>
      <p className="mt-2 text-sm leading-6 text-[hsl(var(--muted-foreground))]">{stage.detail}</p>
      {waitingLong && !errorMessage ? (
        <p className="mt-3 rounded-full bg-amber-500/10 px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
          仍在处理中，复杂项目可能需要更长时间
        </p>
      ) : null}
      {(waitingLong || errorMessage) ? (
        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-xs font-semibold hover:bg-[hsl(var(--muted))]"
          >
            重试连接
          </button>
          <button
            type="button"
            onClick={() => window.location.assign("/projects")}
            className="rounded-lg px-3 py-2 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
          >
            返回软件工厂
          </button>
        </div>
      ) : null}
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
  binaryPreview: PreviewTarget | null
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

export function CodePanel({ project, sessionId: sessionIdForWorkspace }: { project: Pick<AgentBoardProject, "id" | "dir_path"> | null; sessionId?: string }) {
  const projectId = String(project?.id ?? "")
  const queryClient = useQueryClient()
  const rootPath = sessionIdForWorkspace ? `/root/智能助手工作空间/${sessionIdForWorkspace}` : (project?.dir_path?.trim() || "/root")
  const projectLocationLabel = getProjectPathDisplayName(rootPath)
  const [selectedTreePath, setSelectedTreePath] = useState<string | null>(null)
  const [openTabs, setOpenTabs] = useState<OpenFileTab[]>([])
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
  const [pathKinds, setPathKinds] = useState<Map<string, "dir" | "file">>(new Map())

  const syncQuery = useQuery({
    queryKey: ["agent-board", "repo-sync", projectId],
    queryFn: () => syncProjectRepo(projectId),
    enabled: !!projectId && !sessionIdForWorkspace,
    refetchInterval: 30_000,
  })

  useEffect(() => {
    setSelectedTreePath(null)
    setOpenTabs([])
    setActiveFilePath(null)
    setSaveError(null)
    setExpandedPaths(new Set([rootPath]))
    setPathKinds(new Map([[rootPath, "dir"]]))
  }, [rootPath])

  const treeQuery = useQuery({
    queryKey: sessionIdForWorkspace
      ? ["session", "dir-entries", sessionIdForWorkspace, rootPath]
      : ["agent-board", "dir-entries", projectId, rootPath],
    queryFn: () => sessionIdForWorkspace
      ? fetchSessionDirEntries(sessionIdForWorkspace, rootPath)
      : fetchDirEntries(rootPath),
    enabled: sessionIdForWorkspace ? !!sessionIdForWorkspace : (!!projectId && (syncQuery.isSuccess || syncQuery.isError)),
    select: sortDirEntries,
  })

  useEffect(() => {
    if (!syncQuery.dataUpdatedAt || !projectId) return
    void queryClient.invalidateQueries({ queryKey: ["agent-board", "dir-entries", projectId] })
  }, [projectId, queryClient, syncQuery.dataUpdatedAt])

  const handleEntriesLoaded = useCallback((entries: AgentBoardDirEntry[]) => {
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
      const encodedPath = encodeURIComponent(path)
      const fileUrl = sessionIdForWorkspace
        ? `/api/sessions/${sessionIdForWorkspace}/files/${encodedPath}`
        : `/api/agent-board/projects/${projectId}/files-raw/${encodedPath}`
      const downloadUrl = getAuthedUrl(fileUrl)
      let binaryTarget = buildBinaryPreviewTarget(fileUrl, downloadUrl, path, fileName)

      // 需要后端 soffice 转 PDF 的 Office 格式（Visio 等），仅在 session 关联时可用
      if (!binaryTarget && sessionIdForWorkspace && isOfficePdfPreviewable(fileName)) {
        const pdfUrl = getAuthedUrl(
          `/api/sessions/${sessionIdForWorkspace}/preview-pdf/${encodedPath}`,
        )
        binaryTarget = { type: "pdf", content: pdfUrl, title: fileName, key: path }
      }

      if (binaryTarget) {
        setOpenTabs((current) => {
          if (current.some((tab) => tab.path === path)) return current
          return [
            ...current,
            {
              path,
              name: fileName,
              content: "",
              originalContent: "",
              language: "",
              isLoading: false,
              error: null,
              binaryPreview: binaryTarget,
            },
          ]
        })
        return
      }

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
            binaryPreview: null,
          },
        ]
      })

      try {
        const file = sessionIdForWorkspace
          ? await fetchSessionFile(sessionIdForWorkspace, path)
          : await fetchProjectFile(projectId, path)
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
    [openTabs, projectId, sessionIdForWorkspace],
  )

  const handleSave = useCallback(async () => {
    if ((!projectId && !sessionIdForWorkspace) || !activeTab || activeTab.isLoading) return
    setSaveError(null)
    try {
      if (sessionIdForWorkspace) {
        await saveSessionFile(sessionIdForWorkspace, activeTab.path, activeTab.content)
      } else {
        await saveProjectFile(projectId, activeTab.path, activeTab.content)
      }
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
  }, [activeTab, projectId, sessionIdForWorkspace])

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

  const treeSelectedPath = selectedTreePath ?? activeFilePath ?? rootPath
  const activeLines = activeTab?.content.split("\n") ?? []
  const activeDisplayPath = activeTab?.path
    ? activeTab.path.replace(rootPath, "").replace(/^\/+/, "")
    : ""

  return (
    <PanelGroup direction="horizontal" className="h-full min-h-0">
      <Panel defaultSize={20} minSize={12}>
        <section className="flex h-full min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[#fbfbfc]">
          <div className="border-b border-[hsl(var(--border))] bg-white px-3 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-1.5">
                  <GitBranch size={15} className="shrink-0 text-[#5b5bd6]" />
                  <h3 className="truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
                    项目文件
                  </h3>
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-[hsl(var(--muted-foreground))]">
                  展示本地 Git main 分支的当前文件
                </p>
              </div>
              {!sessionIdForWorkspace ? (
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${
                    syncQuery.isFetching
                      ? "bg-amber-50 text-amber-700 ring-amber-200"
                      : syncQuery.isError || syncQuery.data?.state === "failed"
                        ? "bg-red-50 text-red-600 ring-red-200"
                        : "bg-emerald-50 text-emerald-700 ring-emerald-200"
                  }`}
                  title={
                    syncQuery.isFetching
                        ? "正在同步本地 main"
                      : syncQuery.isError
                        ? syncQuery.error instanceof Error ? syncQuery.error.message : "同步失败"
                        : syncQuery.data?.state === "failed"
                          ? syncQuery.data.message || "同步失败"
                          : "已同步本地 Git main"
                  }
                >
                  {syncQuery.isFetching ? (
                    <Loader2 size={10} className="animate-spin" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-current" />
                  )}
                  {syncQuery.isFetching
                    ? "同步中"
                    : syncQuery.isError || syncQuery.data?.state === "failed"
                      ? "同步失败"
                      : "已同步"}
                </span>
              ) : null}
            </div>
            <div className="mt-2.5 truncate rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-2.5 py-1.5 font-mono text-[12px] text-[hsl(var(--muted-foreground))]" title={rootPath}>
              {projectLocationLabel}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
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
                className="agent-board-filetree h-full !rounded-none !border-0 !bg-transparent p-0 font-sans text-[12px] leading-5 [&>div]:p-0 [&_.size-4.text-primary]:hidden [&_.ml-4]:ml-2 [&_.border-l]:border-l-[hsl(var(--border))] [&_.rounded.px-2.py-1]:!px-1.5 [&_.rounded.px-2.py-1]:!py-0.5 [&_.border-none.bg-transparent.px-2.py-1]:!px-1.5 [&_.border-none.bg-transparent.px-2.py-1]:!py-0.5"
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
                    <AgentBoardTreeNodeView
                      key={entry.path}
                      projectId={projectId}
                      sessionId={sessionIdForWorkspace}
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
      </Panel>

      <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />

      <Panel minSize={30}>
        <section className="flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
        {openTabs.length > 0 ? (
          <div className="flex h-[38px] shrink-0 items-end justify-between gap-2 overflow-x-auto border-b border-[hsl(var(--border))] bg-[#fafafa] px-2">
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

        <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-4">
          <Code2 size={13} className="text-[hsl(var(--muted-foreground))]" />
          <div className="truncate font-mono text-[11.5px] text-[hsl(var(--muted-foreground))]">
            {activeDisplayPath || "请选择文件树中的文件以打开文件。"}
          </div>
          <div className="flex-1" />
          {activeTab ? (
            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
              {activeTab.language} · {activeLines.length} 行
            </span>
          ) : null}
        </div>

        {saveError ? (
          <div className="border-b border-[hsl(var(--border))] bg-red-500/10 px-3.5 py-2 text-xs text-red-600">
            {saveError}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 bg-white">
          {!activeTab ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              请选择文件树中的文件以打开文件。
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
            <ReadOnlyPreview
              target={activeTab.binaryPreview ?? {
                type: resolveTextPreviewType(activeTab.name),
                content: activeTab.content,
                title: activeTab.name,
                key: activeTab.path,
              }}
            />
          )}
        </div>
        </section>
      </Panel>
    </PanelGroup>
  )
}

function AgentBoardTreeNodeView({
  projectId,
  sessionId: sessionIdForWorkspace,
  path,
  name,
  expandedPaths,
  onEntriesLoaded,
}: {
  projectId: string
  sessionId?: string
  path: string
  name: string
  expandedPaths: Set<string>
  onEntriesLoaded: (entries: AgentBoardDirEntry[]) => void
}) {
  const isExpanded = expandedPaths.has(path)
  const query = useQuery({
    queryKey: sessionIdForWorkspace
      ? ["session", "dir-entries", sessionIdForWorkspace, path]
      : ["agent-board", "dir-entries", projectId, path],
    queryFn: () => sessionIdForWorkspace
      ? fetchSessionDirEntries(sessionIdForWorkspace, path)
      : fetchDirEntries(path),
    enabled: isExpanded && (sessionIdForWorkspace ? !!sessionIdForWorkspace : Boolean(projectId)),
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
            <AgentBoardTreeNodeView
              key={entry.path}
              projectId={projectId}
              sessionId={sessionIdForWorkspace}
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

function gitChangeLabel(change: AgentBoardGitChange) {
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

export function GitPanel({ project }: { project: Pick<AgentBoardProject, "id" | "dir_path"> | null }) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  const [message, setMessage] = useState("chore: 更新项目文件")
  const [actionError, setActionError] = useState("")
  const [actionStatus, setActionStatus] = useState("")
  const [runningAction, setRunningAction] = useState<"init" | "stage" | "push" | null>(null)
  const [stagingPath, setStagingPath] = useState<string | null>(null)
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null)

  const diffQuery = useQuery({
    queryKey: ["agent-board", "git-diff", projectId, selectedDiffPath],
    queryFn: () => fetchGitFileDiff(projectId, selectedDiffPath!),
    enabled: !!projectId && !!selectedDiffPath,
  })

  const gitQuery = useQuery({
    queryKey: ["agent-board", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
  })

  const gitStatus = gitQuery.data ?? null
  const changes = gitStatus?.changes ?? []
  const stagedCount = changes.filter((change) => change.index_status !== " " && change.index_status !== "?").length
  const canCommit = Boolean(gitStatus?.is_git && gitStatus.has_project_repo && stagedCount > 0 && message.trim())

  const refreshGit = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["agent-board", "git-status", projectId] })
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

export function PublishPanel({ projectId }: { projectId: string }) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const _projectSessions = sessionsQuery.data ?? []
  const appsQuery = useQuery({
    queryKey: ["agent-board", "published-apps", projectId],
    queryFn: () => fetchProjectPublishedApps(projectId),
    enabled: !!projectId,
    refetchInterval: 30_000,
  })

  const apps = appsQuery.data ?? []
  const activeApp = useMemo(
    () =>
      selectedSessionId
        ? apps.find((a) => a.session_id === selectedSessionId) ?? apps[0] ?? null
        : apps[0] ?? null,
    [apps, selectedSessionId],
  )
  const serviceUrl = activeApp ? resolvePublishedAppUrl(activeApp.url) : null
  const probe = usePortProbe(serviceUrl ?? "")
  const probeDisplay = getProbeDisplay(serviceUrl ? probe.data : undefined)
  const activeStatusLabel = activeApp
    ? (PUBLISH_STATUS_LABELS[activeApp.status] ?? activeApp.status)
    : "等待预览"

  return (
    <div className="flex h-full min-h-0 bg-background">
      <main className="min-w-0 flex-1 overflow-y-auto bg-background">
        <section className="border-b border-border bg-card px-6 py-5">
          <div className="mb-3 flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-emerald-50 text-sm font-bold text-emerald-600 dark:bg-emerald-950 dark:text-emerald-400">
              1
            </span>
            <h3 className="text-base font-semibold text-foreground">开发预览</h3>
            <span className="rounded-md border border-emerald-100 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400">
              临时 · 仅你可见
            </span>
            <div className="flex-1" />
            <span className={`inline-flex items-center gap-1 text-sm ${probeDisplay.textClass}`}>
              <span className={`h-2 w-2 rounded-full ${probeDisplay.dotClass}`} />
              {activeApp ? activeStatusLabel : "未创建"}
            </span>
          </div>

          <div className="mb-3 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
            <ArrowUpRight size={15} className="text-primary" />
            <span className="min-w-0 flex-1 truncate font-mono text-sm text-primary">
              {serviceUrl || "等待开发会话发布预览地址"}
            </span>
            {serviceUrl ? (
              <a
                href={serviceUrl}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-accent"
              >
                打开预览
              </a>
            ) : null}
          </div>

          <p className="text-sm leading-6 text-muted-foreground">
            随智能体改动自动更新，用于联调与确认；不对外，不占用正式地址。
          </p>

          <div className="mt-3 overflow-hidden rounded-lg border border-border">
            <div className="flex items-center gap-2 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground">
              <ChevronRight size={14} />
              运行详情（端口 / 进程 / 输出）
              <div className="flex-1" />
              <span className="font-mono text-xs text-emerald-600 dark:text-emerald-400">
                {activeApp ? `${activeApp.app_port} -> ${activeApp.host_port}` : "等待中"}
              </span>
            </div>
            <div className="flex flex-wrap gap-2 px-3 py-2 font-mono text-xs text-muted-foreground">
              {activeApp ? (
                <>
                  <span className="rounded-md bg-muted px-2 py-1">应用 :{activeApp.app_port}</span>
                  <span className="rounded-md bg-muted px-2 py-1">主机 :{activeApp.host_port}</span>
                  <span className="rounded-md bg-muted px-2 py-1">
                    {probeDisplay.label || activeStatusLabel}
                  </span>
                </>
              ) : (
                <span className="rounded-md bg-muted px-2 py-1">
                  暂无预览端口
                </span>
              )}
            </div>
          </div>
        </section>

        <div className="flex items-center gap-2 border-b border-border px-6 py-4 text-sm text-muted-foreground">
          <ChevronRight size={14} className="rotate-90" />
          确认无误后，正式发布给真实用户
        </div>

        <section className="border-b border-border bg-card px-6 py-5">
          <div className="mb-3 flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-foreground text-sm font-bold text-background">
              2
            </span>
            <h3 className="text-base font-semibold text-foreground">正式发布</h3>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              生产 · 对外
            </span>
            <div className="flex-1" />
            <span className="text-sm text-muted-foreground">
              {apps.length > 0 ? "可发布" : "未部署"}
            </span>
          </div>
          <p className="mb-4 text-sm leading-6 text-muted-foreground">
            稳定地址，面向真实用户访问；发布成功后该应用可进入正式服务列表。
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!activeApp}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-foreground px-4 text-sm font-medium text-background disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Rocket size={15} />
              部署到生产
            </button>
            <span className="text-sm text-muted-foreground">
              将使用当前预览中的版本
            </span>
          </div>
        </section>

        <section className="px-6 py-5">
          <div className="mb-3 text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            发布历史
          </div>
          <div className="space-y-3">
            {apps.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-card px-4 py-6 text-sm text-muted-foreground">
                暂无发布记录。开发会话创建预览后会出现在这里。
              </div>
            ) : (
              apps.map((app) => {
                const statusLabel = PUBLISH_STATUS_LABELS[app.status] ?? app.status
                const dotClass = PUBLISH_STATUS_DOT[app.status] ?? PUBLISH_STATUS_DOT.exited
                const isActive = activeApp?.session_id === app.session_id
                return (
                  <button
                    key={app.session_id}
                    type="button"
                    className={`flex w-full items-start gap-3 rounded-lg border bg-card px-4 py-3 text-left ${
                      isActive ? "border-primary/40 ring-1 ring-primary/40" : "border-border"
                    }`}
                    onClick={() => setSelectedSessionId(app.session_id)}
                  >
                    <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-foreground">{app.name}</div>
                      <div className="mt-1 font-mono text-xs text-muted-foreground">
                        :{app.app_port} -&gt; :{app.host_port} · {formatPublishTime(app.created_at)}
                      </div>
                    </div>
                    <span className="rounded-md border border-emerald-100 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400">
                      {statusLabel}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </section>
      </main>

      <aside className="flex w-[380px] shrink-0 flex-col border-l border-border bg-card">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
          <span className="text-sm font-medium text-foreground">发布日志</span>
          <span className="font-mono text-xs text-muted-foreground">预览</span>
          <div className="flex-1" />
          <button
            type="button"
            className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            title="刷新"
            onClick={() => void appsQuery.refetch()}
          >
            <RefreshCw size={13} className={appsQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 font-mono text-sm leading-7 text-foreground">
          {appsQuery.isLoading || sessionsQuery.isLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              加载发布状态...
            </div>
          ) : activeApp ? (
            <>
              <div><span className="text-emerald-400">$</span> blade publish preview</div>
              <div>应用: {activeApp.name}</div>
              <div>端口: {activeApp.app_port} -&gt; {activeApp.host_port}</div>
              <div>状态: {activeStatusLabel}</div>
              <div>探测: {probeDisplay.label || "检测中"}</div>
              <div className="text-emerald-400">预览就绪: {serviceUrl}</div>
            </>
          ) : (
            <>
              <div><span className="text-emerald-400">$</span> 等待预览</div>
              <div>当前项目暂无已发布的应用</div>
              <div>请通过智能体启动开发预览</div>
            </>
          )}
        </div>
      </aside>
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

type PortProbeQuery = UseQueryResult<ProbeResult, Error>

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

export function ServicePanel({ projectId }: { projectId: string }) {
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const [selectedService, setSelectedService] = useState<ServiceEntry | null>(null)

  const agentConfigsQuery = useQuery({
    queryKey: ["agent-board", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const serviceLabelMap = useMemo(
    () => Object.fromEntries((agentConfigsQuery.data ?? []).map((c) => [c.agent_key, c.alias])),
    [agentConfigsQuery.data],
  )

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const factorySessions = sessionsQuery.data ?? []
  const sessionIds = factorySessions.map((s) => s.session_id)

  // Fetch session details (ports) + background tasks for all sessions
  const servicesQuery = useQuery({
    queryKey: ["agent-board", "all-services", projectId, sessionIds.join(",")],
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
        factorySession: AgentBoardSession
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
    const typeLabel = serviceLabelMap[fs.session_type] ?? displayBizRole(fs.session_type)
    const title = storeSession?.intent && storeSession.intent !== typeLabel
      ? storeSession.intent
      : fs.label || typeLabel || "对话"
    const runningTasks = tasks.filter((t) => t.status === "running" || t.status === "done" || t.status === "succeeded")
    return ports.flatMap((port) => {
      const matchedTask = runningTasks.find((t) => t.command?.includes(String(port.container_port)))
      if (!matchedTask) return []
      return {
        sessionId: fs.session_id,
        sessionTitle: title,
        typeLabel,
        containerPort: port.container_port,
        hostPort: port.host_port,
        taskId: matchedTask.id,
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
                    const url = group.solutionId === "app-dev"
                      ? `/p/${projectId}/chat/${group.sessionId}`
                      : group.solutionId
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
  probe: PortProbeQuery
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
    queryKey: ["agent-board", "service-log", sessionId, taskId],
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
