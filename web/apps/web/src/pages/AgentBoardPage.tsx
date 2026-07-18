import { apiFetchResponse } from "@blade-hq/agent-kit/react"
import { AgentBoardHeader } from "@/components/layout/AgentBoardHeader"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowRightLeft, ChevronRight, Folder, FolderOpen, Pencil, Trash2, X } from "lucide-react"
import { useCallback, useMemo, useState } from "react"
import { useLocation } from "wouter"

const API = "/api/agent-board"

// ── Types & API helpers ────────────────────────────────────────────────────

interface AgentBoardProject {
  id: number
  name: string
  description: string
  dir_path: string
  create_mode: string
  code_source: "gitea" | "local_git"
  source_repo_url: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
  initialization_session_id?: string
}

interface DirEntry {
  name: string
  path: string
  is_dir: boolean
}

async function fetchProjects(): Promise<AgentBoardProject[]> {
  const resp = await apiFetchResponse(`${API}/projects`)
  if (!resp.ok) throw new Error("Failed to load projects")
  return resp.json()
}

interface CreatePayload {
  name: string
  description: string
  create_mode: string
  source_path?: string
}

async function createProject(payload: CreatePayload): Promise<AgentBoardProject> {
  const formData = new FormData()
  formData.append("name", payload.name)
  formData.append("description", payload.description)
  formData.append("create_mode", payload.create_mode)
  if (payload.source_path) formData.append("source_path", payload.source_path)
  const resp = await apiFetchResponse(`${API}/projects`, { method: "POST", body: formData })
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: "创建失败" }))
    throw new Error(err.detail ?? "创建失败")
  }
  return resp.json()
}

async function updateProject(id: number, payload: { name: string; description: string }): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update project")
}

async function deleteProject(id: number): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`, { method: "DELETE" })
  if (!resp.ok) throw new Error("Failed to delete project")
}

interface MigrationResult {
  state: "migrated" | "already_migrated"
  message: string
}

async function migrateProject(id: number): Promise<MigrationResult> {
  const resp = await apiFetchResponse(`${API}/projects/${id}/migrate-to-local-git`, {
    method: "POST",
  })
  const payload = await resp.json().catch(() => null)
  if (!resp.ok) {
    const detail = payload?.detail
    throw new Error(
      typeof detail === "string"
        ? detail
        : detail?.message || "迁移失败，请检查 Gitea 仓库连接后重试",
    )
  }
  return payload
}

async function listDir(dirPath: string): Promise<DirEntry[]> {
  const resp = await apiFetchResponse(`${API}/ls/${encodeURIComponent(dirPath)}`)
  if (!resp.ok) return []
  return resp.json()
}

// ── Shared constants ───────────────────────────────────────────────────────

const PROJECT_COLORS = [
  "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] dark:bg-[hsl(var(--primary))] dark:text-white",
  "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-600 dark:text-white",
  "bg-amber-500/10 text-amber-600 dark:bg-amber-500 dark:text-white",
  "bg-violet-500/10 text-violet-600 dark:bg-violet-600 dark:text-white",
]

const STATUS_MAP: Record<string, { label: string; className: string }> = {
  running: {
    label: "服务运行中",
    className: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  },
  pending: {
    label: "待提交",
    className: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  },
  stopped: {
    label: "已停止",
    className: "border-[hsl(var(--border))] bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
  },
}

// ── Shared UI atoms ────────────────────────────────────────────────────────

const inputClass =
  "w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
const labelClass = "mb-1 block text-sm"
const btnCancel =
  "rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
const btnPrimary =
  "rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50"

const _HIDDEN_DIRS = new Set(["智能助手工作空间"])

// ── Directory picker ───────────────────────────────────────────────────────

function DirPicker({
  currentPath,
  onSelect,
  folderSuffix,
  onFolderSuffixChange,
  onBrowseChange,
}: {
  currentPath: string
  /** Non-suffix mode: called on "选择此目录" click. */
  onSelect: (path: string) => void
  /** If provided, renders an editable folder name input appended to the browsed path. */
  folderSuffix?: string
  onFolderSuffixChange?: (v: string) => void
  /** Suffix mode: called whenever browsePath changes so parent can track the real parent dir. */
  onBrowseChange?: (path: string) => void
}) {
  const [browsePath, setBrowsePath] = useState(currentPath || "/root")

  const navigate = useCallback(
    (path: string) => {
      setBrowsePath(path)
      onBrowseChange?.(path)
    },
    [onBrowseChange],
  )

  const dirQuery = useQuery({
    queryKey: ["agent-board", "ls", browsePath],
    queryFn: () => listDir(browsePath),
  })

  const entries = dirQuery.data ?? []
  const dirs = useMemo(() => entries.filter((e) => e.is_dir && !_HIDDEN_DIRS.has(e.name)), [entries])

  const hasSuffix = folderSuffix !== undefined
  const folderConflict = useMemo(
    () => hasSuffix && !!folderSuffix && entries.some((e) => e.name === folderSuffix),
    [hasSuffix, folderSuffix, entries],
  )

  const pathSegments = useMemo(() => {
    const parts = browsePath.split("/").filter(Boolean)
    const segs: { label: string; path: string }[] = []
    let acc = ""
    for (const part of parts) {
      acc = `${acc}/${part}`
      segs.push({ label: part, path: acc })
    }
    return segs
  }, [browsePath])

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
      {/* Breadcrumb */}
      <div className="flex flex-wrap items-center gap-0.5 border-b border-[hsl(var(--border))] px-3 py-2 text-xs">
        {pathSegments.map((seg, i) => (
          <span key={seg.path} className="flex items-center gap-0.5">
            {i > 0 ? <ChevronRight size={12} className="text-[hsl(var(--muted-foreground))]" /> : null}
            <button
              type="button"
              className={`rounded px-1 py-0.5 ${
                i === pathSegments.length - 1
                  ? "font-semibold text-[hsl(var(--primary))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
              onClick={() => navigate(seg.path)}
            >
              {seg.label}
            </button>
          </span>
        ))}
      </div>

      {/* Directory list */}
      <div className="max-h-[200px] min-h-[100px] overflow-y-auto p-1.5">
        {dirQuery.isLoading ? (
          <p className="px-2 py-3 text-center text-xs text-[hsl(var(--muted-foreground))]">加载中...</p>
        ) : dirs.length === 0 ? (
          <p className="px-2 py-3 text-center text-xs text-[hsl(var(--muted-foreground))]">空目录</p>
        ) : (
          dirs.map((dir) => (
            <button
              key={dir.path}
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-[hsl(var(--muted))]"
              onClick={() => navigate(dir.path)}
            >
              <Folder size={15} className="shrink-0 text-[hsl(var(--primary))]" />
              <span className="truncate">{dir.name}</span>
            </button>
          ))
        )}
      </div>

      {/* Footer */}
      <div className="border-t border-[hsl(var(--border))] px-3 py-2">
        {hasSuffix ? (
          <>
            <div className="flex items-center gap-0 text-xs">
              <span className="shrink-0 text-[hsl(var(--muted-foreground))]">{browsePath}/</span>
              <input
                className="min-w-0 flex-1 border-none bg-transparent px-0 py-0 text-xs font-semibold outline-none"
                value={folderSuffix}
                onChange={(e) => onFolderSuffixChange?.(e.target.value)}
                placeholder="文件夹名"
              />
            </div>
            {folderConflict ? (
              <p className="mt-1 text-xs text-[hsl(var(--destructive))]">
                目录已存在: {browsePath}/{folderSuffix}
              </p>
            ) : null}
            {!folderConflict && folderSuffix ? (
              <p className="mt-1 text-xs text-emerald-600 dark:text-emerald-400">可用</p>
            ) : null}
          </>
        ) : (
          <div className="flex items-center justify-between">
            <span className="truncate text-xs text-[hsl(var(--muted-foreground))]">{browsePath}</span>
            <button
              type="button"
              className="shrink-0 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90"
              onClick={() => onSelect(browsePath)}
            >
              选择此目录
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Create dialog: blank ───────────────────────────────────────────────────

function CreateBlankDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (p: AgentBoardProject) => void | Promise<void>
}) {
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [error, setError] = useState("")

  const createMutation = useMutation({
    mutationFn: createProject,
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })

  const canSubmit = name.trim().length > 0 && !createMutation.isPending

  return (
    <DialogShell title="新建" onClose={onClose}>
      <div className="grid gap-4">
        <label className="block">
          <span className={labelClass}>项目名称</span>
          <input
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：政企项目管理门户"
          />
        </label>

        <label className="block">
          <span className={labelClass}>描述</span>
          <textarea
            rows={2}
            className={inputClass}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="项目描述，如：CRM、项目看板、合同附件与审批流的内部系统"
          />
        </label>

      </div>

      {error ? <p className="mt-3 text-xs text-[hsl(var(--destructive))]">{error}</p> : null}

      <div className="mt-5 flex items-center justify-end gap-2">
        <button type="button" className={btnCancel} onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={!canSubmit}
          onClick={() =>
            createMutation.mutate({
              name: name.trim(),
              description: description.trim(),
              create_mode: "blank",
            })
          }
        >
          {createMutation.isPending ? "创建中..." : "确认创建"}
        </button>
      </div>
    </DialogShell>
  )
}

// ── Create dialog: local ───────────────────────────────────────────────────

function CreateLocalDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (p: AgentBoardProject) => void | Promise<void>
}) {
  const [selectedDir, setSelectedDir] = useState("")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [error, setError] = useState("")

  const handleDirSelect = useCallback((path: string) => {
    setSelectedDir(path)
    const dirName = path.split("/").pop() ?? ""
    setName((prev) => (prev ? prev : dirName))
  }, [])

  const createMutation = useMutation({
    mutationFn: createProject,
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })

  const normalizedDir = selectedDir.replace(/\/+$/, "") || "/"
  const managedRoot = "/root/projects"
  const sourceIsTooBroad =
    normalizedDir === managedRoot ||
    managedRoot.startsWith(normalizedDir === "/" ? "/" : `${normalizedDir}/`)
  const sourceIsManagedInternal =
    normalizedDir === `${managedRoot}/.repos` ||
    normalizedDir.startsWith(`${managedRoot}/.repos/`)
  const sourceIsInvalid = sourceIsTooBroad || sourceIsManagedInternal
  const canSubmit =
    name.trim().length > 0 &&
    selectedDir.length > 0 &&
    !sourceIsInvalid &&
    !createMutation.isPending

  return (
    <DialogShell title="从本地目录新建" onClose={onClose}>
      <div className="grid gap-4">
        <label className="block">
          <span className={labelClass}>项目名称</span>
          <input
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="从目录名自动填充"
          />
        </label>

        <label className="block">
          <span className={labelClass}>描述</span>
          <textarea
            rows={2}
            className={inputClass}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="工作描述，如：修复 XX 系统的问题"
          />
        </label>

        <div>
          <span className={labelClass}>选择已有目录</span>
          <DirPicker currentPath="/root" onSelect={handleDirSelect} />
          {selectedDir ? (
            sourceIsInvalid ? (
              <p className="mt-1.5 text-xs text-[hsl(var(--destructive))]">
                请选择具体的项目目录，不能选择项目管理目录或内部代码源。
              </p>
            ) : (
              <p className="mt-1.5 flex items-center gap-1.5 text-xs text-[hsl(var(--primary))]">
                <FolderOpen size={13} />
                {selectedDir}
              </p>
            )
          ) : null}
        </div>
      </div>

      {error ? <p className="mt-3 text-xs text-[hsl(var(--destructive))]">{error}</p> : null}

      <div className="mt-5 flex items-center justify-end gap-2">
        <button type="button" className={btnCancel} onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={!canSubmit}
          onClick={() =>
            createMutation.mutate({
              name: name.trim(),
              description: description.trim(),
              create_mode: "local",
              source_path: selectedDir,
            })
          }
        >
          {createMutation.isPending ? "创建中..." : "确认创建"}
        </button>
      </div>
    </DialogShell>
  )
}

// ── Collapsible clone location ──────────────────────────────────────────────

// ── Dialog shell ───────────────────────────────────────────────────────────

function DialogShell({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button
            type="button"
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  )
}

// ── Main page ──────────────────────────────────────────────────────────────

type CreateMode = "blank" | "local" | null

export function AgentBoardPage() {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const [createMode, setCreateMode] = useState<CreateMode>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)
  const [pendingMigrationId, setPendingMigrationId] = useState<number | null>(null)
  const [migrationMessage, setMigrationMessage] = useState("")

  const projectsQuery = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchProjects,
  })

  const updateMutation = useMutation({
    mutationFn: (p: { id: number; name: string; description: string }) =>
      updateProject(p.id, { name: p.name, description: p.description }),
    onSuccess: () => {
      setEditingId(null)
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteProject,
    onSuccess: () => {
      setPendingDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
    },
  })

  const migrationMutation = useMutation({
    mutationFn: migrateProject,
    onSuccess: (result) => {
      setMigrationMessage(result.message)
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
    },
  })

  const handleCreated = useCallback(
    (created: AgentBoardProject) => {
      setCreateMode(null)
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      navigate(
        created.initialization_session_id
          ? `/p/${created.id}/chat/${created.initialization_session_id}`
          : `/p/${created.id}/chat`,
      )
    },
    [queryClient, navigate],
  )

  const projects = projectsQuery.data ?? []

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <AgentBoardHeader />

      {/* Main content */}
      <div className="space-y-4 px-6 py-7">
        {/* Create entry shortcuts */}
        <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex items-center justify-between gap-4 px-5 pt-5">
            <div className="flex items-baseline gap-2.5">
              <h2 className="text-lg font-extrabold">新建项目</h2>
              <p className="text-[13px] text-[hsl(var(--muted-foreground))]">创建工作空间后直接进入项目</p>
            </div>
            <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary))]">
              2 种入口
            </span>
          </div>
          <div className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2">
            <button
              type="button"
              className="flex flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setCreateMode("blank")}
            >
              <div className="mb-4 flex w-full items-center justify-between">
                <span className="grid h-10 w-10 place-items-center rounded-full bg-[hsl(var(--primary))]/10 text-sm font-extrabold text-[hsl(var(--primary))] dark:bg-[hsl(var(--primary))] dark:text-white">+</span>
                <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary))]">新目录</span>
              </div>
              <p className="text-lg font-extrabold">完全新建</p>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">创建本地目录、初始化模板、生成首个对话。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-5">
                <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">Golden Path</span>
              </div>
            </button>

            <button
              type="button"
              className="flex flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setCreateMode("local")}
            >
              <div className="mb-4 flex w-full items-center justify-between">
                <span className="grid h-10 w-10 place-items-center rounded-full bg-amber-500/10 text-sm font-extrabold text-amber-600 dark:bg-amber-500 dark:text-white">D</span>
                <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 text-xs font-semibold text-amber-700 dark:text-amber-400">选择目录</span>
              </div>
              <p className="text-lg font-extrabold">从本地目录新建</p>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">扫描已有代码结构，补齐项目索引和会话上下文。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-5">
                <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2.5 py-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">保留现有代码</span>
              </div>
            </button>

          </div>
        </div>

        {/* Recent projects */}
        <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex items-center justify-between gap-4 px-5 pt-5">
            <div className="flex items-baseline gap-2.5">
              <h2 className="text-lg font-extrabold">最近项目</h2>
              <p className="text-[13px] text-[hsl(var(--muted-foreground))]">进入后固定当前项目上下文</p>
            </div>
            {projects.length > 0 ? (
              <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                {projects.length} 个可用
              </span>
            ) : null}
          </div>

          <div className="p-5">
            {projectsQuery.isLoading ? <p className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</p> : null}
            {projectsQuery.isError ? <p className="text-sm text-[hsl(var(--destructive))]">加载失败，请稍后重试。</p> : null}
            {!projectsQuery.isLoading && projects.length === 0 ? (
              <p className="text-sm text-[hsl(var(--muted-foreground))]">还没有项目，先创建一个。</p>
            ) : null}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {projects.map((project, idx) => {
                const color = PROJECT_COLORS[idx % PROJECT_COLORS.length]
                const status = STATUS_MAP[project.status] ?? STATUS_MAP.stopped
                const initial = project.name.charAt(0).toUpperCase()
                return (
                  <button
                    key={project.id}
                    type="button"
                    className="group flex flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
                    onClick={() => navigate(`/p/${project.id}/chat`)}
                  >
                    <div className="mb-4 flex w-full items-center justify-between">
                      <span className={`grid h-10 w-10 place-items-center rounded-full text-sm font-extrabold ${color}`}>
                        {initial}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${status.className}`}>
                          {status.label}
                        </span>
                        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          {project.code_source === "gitea" ? (
                            <button
                              type="button"
                              className="rounded p-1 text-amber-600 hover:bg-amber-500/10"
                              title="迁移到本地代码库"
                              onClick={(e) => {
                                e.stopPropagation()
                                migrationMutation.reset()
                                setMigrationMessage("")
                                setPendingMigrationId(project.id)
                              }}
                            >
                              <ArrowRightLeft size={14} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                            onClick={(e) => {
                              e.stopPropagation()
                              setEditingId(project.id)
                              setEditName(project.name)
                              setEditDescription(project.description)
                            }}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                            onClick={(e) => {
                              e.stopPropagation()
                              setPendingDeleteId(project.id)
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                    </div>
                    <p className="text-lg font-extrabold">{project.name}</p>
                    {project.description ? (
                      <p className="mt-1.5 line-clamp-2 text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">{project.description}</p>
                    ) : null}
                    <div className="mt-auto flex flex-wrap gap-2 pt-5">
                      <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary))]">
                        本地目录
                      </span>
                      {project.code_source === "gitea" ? (
                        <button
                          type="button"
                          className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-semibold text-amber-700 hover:bg-amber-500/20 dark:text-amber-400"
                          onClick={(e) => {
                            e.stopPropagation()
                            migrationMutation.reset()
                            setMigrationMessage("")
                            setPendingMigrationId(project.id)
                          }}
                        >
                          迁移到本地代码库
                        </button>
                      ) : null}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Create dialogs */}
      {createMode === "blank" ? <CreateBlankDialog onClose={() => setCreateMode(null)} onCreated={handleCreated} /> : null}
      {createMode === "local" ? <CreateLocalDialog onClose={() => setCreateMode(null)} onCreated={handleCreated} /> : null}

      {/* Edit dialog */}
      {editingId !== null ? (
        <DialogShell title="编辑项目" onClose={() => setEditingId(null)}>
          <div className="grid gap-4">
            <label className="block">
              <span className={labelClass}>项目名称</span>
              <input className={inputClass} value={editName} onChange={(e) => setEditName(e.target.value)} />
            </label>
            <label className="block">
              <span className={labelClass}>描述</span>
              <textarea rows={3} className={inputClass} value={editDescription} onChange={(e) => setEditDescription(e.target.value)} />
            </label>
          </div>
          <div className="mt-5 flex items-center justify-end gap-2">
            <button type="button" className={btnCancel} onClick={() => setEditingId(null)}>
              取消
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={!editName.trim() || updateMutation.isPending}
              onClick={() => updateMutation.mutate({ id: editingId, name: editName.trim(), description: editDescription.trim() })}
            >
              {updateMutation.isPending ? "保存中..." : "保存"}
            </button>
          </div>
        </DialogShell>
      ) : null}

      {/* Delete confirmation */}
      {pendingDeleteId !== null ? (
        <DialogShell title="确认删除项目" onClose={() => setPendingDeleteId(null)}>
          <p className="text-sm leading-6 text-[hsl(var(--muted-foreground))]">删除后将移除该项目及其所有数据，此操作不可撤销。</p>
          <div className="mt-5 flex items-center justify-end gap-2">
            <button type="button" className={btnCancel} onClick={() => setPendingDeleteId(null)}>
              取消
            </button>
            <button
              type="button"
              className="rounded-lg bg-[hsl(var(--destructive))] px-4 py-2 text-sm font-medium text-[hsl(var(--destructive-foreground))] shadow-sm hover:opacity-90 disabled:opacity-50"
              disabled={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate(pendingDeleteId)}
            >
              {deleteMutation.isPending ? "删除中..." : "确认删除"}
            </button>
          </div>
        </DialogShell>
      ) : null}

      {pendingMigrationId !== null ? (
        <DialogShell
          title="迁移到本地代码库"
          onClose={() => {
            if (!migrationMutation.isPending) setPendingMigrationId(null)
          }}
        >
          <p className="text-sm leading-6 text-[hsl(var(--muted-foreground))]">
            系统会镜像 Gitea 的提交、分支和标签，校验完成后切换项目代码源。Gitea 仓库和原地址会保留，PR、评论和审批状态不会迁移。
          </p>
          <div className="mt-4 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 py-2 text-xs leading-6 text-[hsl(var(--muted-foreground))]">
            迁移前检查 → 镜像 Gitea 仓库 → 校验 Git 对象与分支 → 切换代码事实源 → 更新工作目录 origin → 完成
          </div>
          {migrationMessage ? (
            <p className="mt-3 text-sm text-emerald-600 dark:text-emerald-400">{migrationMessage}</p>
          ) : null}
          {migrationMutation.isError ? (
            <p className="mt-3 text-sm text-[hsl(var(--destructive))]">
              {migrationMutation.error instanceof Error ? migrationMutation.error.message : "迁移失败"}
            </p>
          ) : null}
          <div className="mt-5 flex items-center justify-end gap-2">
            <button
              type="button"
              className={btnCancel}
              disabled={migrationMutation.isPending}
              onClick={() => setPendingMigrationId(null)}
            >
              {migrationMessage ? "关闭" : "取消"}
            </button>
            {!migrationMessage ? (
              <button
                type="button"
                className={btnPrimary}
                disabled={migrationMutation.isPending}
                onClick={() => migrationMutation.mutate(pendingMigrationId)}
              >
                {migrationMutation.isPending ? "迁移中..." : "开始迁移"}
              </button>
            ) : null}
          </div>
        </DialogShell>
      ) : null}
    </div>
  )
}
