import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Pencil, Trash2, X } from "lucide-react"
import { useMemo, useState } from "react"
import { useLocation } from "wouter"

// TODO: replace with real API when backend is ready
const FACTORY_V2_API_BASE = "/api/factory-v2"

interface FactoryV2Project {
  id: number
  name: string
  description: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
}

async function fetchProjects(): Promise<FactoryV2Project[]> {
  const resp = await fetch(`${FACTORY_V2_API_BASE}/projects`)
  if (!resp.ok) throw new Error("Failed to load projects")
  return resp.json()
}

async function createProject(payload: { name: string; description: string }): Promise<FactoryV2Project> {
  const resp = await fetch(`${FACTORY_V2_API_BASE}/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to create project")
  return resp.json()
}

async function updateProject(id: number, payload: { name: string; description: string }): Promise<void> {
  const resp = await fetch(`${FACTORY_V2_API_BASE}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update project")
}

async function deleteProject(id: number): Promise<void> {
  const resp = await fetch(`${FACTORY_V2_API_BASE}/projects/${id}`, { method: "DELETE" })
  if (!resp.ok) throw new Error("Failed to delete project")
}

const PROJECT_COLORS = [
  "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]",
  "bg-emerald-600 text-white dark:bg-emerald-500",
  "bg-amber-500 text-white dark:bg-amber-400 dark:text-black",
  "bg-violet-600 text-white dark:bg-violet-500",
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

export function FactoryV2Page() {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)

  const projectsQuery = useQuery({
    queryKey: ["factory-v2", "projects"],
    queryFn: fetchProjects,
  })

  const createMutation = useMutation({
    mutationFn: createProject,
    onSuccess: (created) => {
      setShowCreateDialog(false)
      setName("")
      setDescription("")
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "projects"] })
      navigate(`/factory-v2/${created.id}`)
    },
  })

  const updateMutation = useMutation({
    mutationFn: (p: { id: number; name: string; description: string }) =>
      updateProject(p.id, { name: p.name, description: p.description }),
    onSuccess: () => {
      setEditingId(null)
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "projects"] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteProject,
    onSuccess: () => {
      setPendingDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "projects"] })
    },
  })

  const canSubmit = useMemo(
    () => name.trim().length > 0 && !createMutation.isPending,
    [name, createMutation.isPending],
  )

  const projects = projectsQuery.data ?? []

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {/* Top bar */}
      <header className="flex h-16 items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6">
        <div className="flex items-center gap-3">
          <img src="/images/logo.png" alt="Blade AI" className="h-8 w-8 rounded-lg object-contain" />
          <div className="flex items-baseline gap-2">
            <span className="text-base font-extrabold">Blade Factory</span>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">应用工厂 v2</span>
          </div>
        </div>
        <div className="flex items-center gap-2.5 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.12)]" />
          <span>本地运行时 online</span>
        </div>
      </header>

      {/* Main content */}
      <div className="mx-auto max-w-[1120px] space-y-4 px-6 py-7">
        {/* Page header */}
        <div className="flex items-end justify-between gap-4 pb-1">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wide text-[hsl(var(--primary))]">Project Entry</p>
            <h1 className="mt-1 text-3xl font-extrabold leading-tight">项目入口</h1>
            <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">选择已有项目，或创建后进入当前项目工作台。</p>
          </div>
        </div>

        {/* Create entry shortcuts */}
        <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex items-end justify-between gap-4 px-5 pt-5">
            <div>
              <h2 className="text-lg font-extrabold">新建项目</h2>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">创建工作空间后直接进入项目</p>
            </div>
            <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary))]">
              3 种入口
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-3">
            {/* 完全新建 */}
            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setShowCreateDialog(true)}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-[hsl(var(--primary))] text-sm font-extrabold text-[hsl(var(--primary-foreground))]">
                  +
                </span>
                <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2 py-0.5 text-xs font-semibold text-[hsl(var(--primary))]">
                  新目录
                </span>
              </div>
              <p className="text-base font-extrabold">完全新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">创建本地目录、初始化模板、生成首个对话。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  Golden Path
                </span>
              </div>
            </button>

            {/* 从本地目录新建 */}
            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setShowCreateDialog(true)}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-amber-500 text-sm font-extrabold text-white dark:bg-amber-400 dark:text-black">
                  D
                </span>
                <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
                  选择目录
                </span>
              </div>
              <p className="text-base font-extrabold">从本地目录新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">扫描已有代码结构，补齐项目索引和会话上下文。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                  保留现有代码
                </span>
              </div>
            </button>

            {/* 从 Gitea repo 新建 */}
            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setShowCreateDialog(true)}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-violet-600 text-sm font-extrabold text-white dark:bg-violet-500">
                  G
                </span>
                <span className="rounded-full border border-violet-500/25 bg-violet-500/10 px-2 py-0.5 text-xs font-semibold text-violet-700 dark:text-violet-400">
                  P2
                </span>
              </div>
              <p className="text-base font-extrabold">从 Gitea repo 新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">克隆远端仓库到本地目录，自动关联 repo。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-violet-500/25 bg-violet-500/10 px-2 py-0.5 text-xs font-semibold text-violet-700 dark:text-violet-400">
                  clone
                </span>
              </div>
            </button>
          </div>
        </div>

        {/* Recent projects */}
        <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex items-end justify-between gap-4 px-5 pt-5">
            <div>
              <h2 className="text-lg font-extrabold">最近项目</h2>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">进入后固定当前项目上下文</p>
            </div>
            {projects.length > 0 ? (
              <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                {projects.length} 个可用
              </span>
            ) : null}
          </div>

          <div className="p-5">
            {projectsQuery.isLoading ? (
              <p className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</p>
            ) : null}
            {projectsQuery.isError ? (
              <p className="text-sm text-[hsl(var(--destructive))]">加载失败，请稍后重试。</p>
            ) : null}
            {!projectsQuery.isLoading && projects.length === 0 ? (
              <p className="text-sm text-[hsl(var(--muted-foreground))]">还没有项目，先创建一个。</p>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {projects.map((project, idx) => {
                const color = PROJECT_COLORS[idx % PROJECT_COLORS.length]
                const status = STATUS_MAP[project.status] ?? STATUS_MAP.stopped
                const initial = project.name.charAt(0).toUpperCase()
                return (
                  <button
                    key={project.id}
                    type="button"
                    className="group flex min-h-[158px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
                    onClick={() => navigate(`/factory-v2/${project.id}`)}
                  >
                    <div className="mb-3.5 flex items-center justify-between gap-2.5">
                      <span
                        className={`grid h-8 w-8 place-items-center rounded-lg text-sm font-extrabold ${color}`}
                      >
                        {initial}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${status.className}`}
                        >
                          {status.label}
                        </span>
                        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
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
                    <p className="text-[17px] font-extrabold">{project.name}</p>
                    {project.description ? (
                      <p className="mt-1 line-clamp-2 text-[13px] text-[hsl(var(--muted-foreground))]">{project.description}</p>
                    ) : null}
                    <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                      <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2 py-0.5 text-xs font-semibold text-[hsl(var(--primary))]">
                        本地目录
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Create dialog */}
      {showCreateDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-lg rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold">新建项目</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                onClick={() => setShowCreateDialog(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 grid gap-4">
              <label className="block">
                <span className="mb-1 block text-sm">项目名称</span>
                <input
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：政企项目管理门户"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="例如：CRM、项目看板、合同附件与审批流的内部系统"
                />
              </label>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowCreateDialog(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50"
                disabled={!canSubmit}
                onClick={() => createMutation.mutate({ name: name.trim(), description: description.trim() })}
              >
                {createMutation.isPending ? "创建中..." : "确认创建"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Edit dialog */}
      {editingId !== null ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-md rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-medium">编辑项目</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setEditingId(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 grid gap-4">
              <label className="block">
                <span className="mb-1 block text-sm">项目名称</span>
                <input
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                />
              </label>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--muted-foreground))]"
                onClick={() => setEditingId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={!editName.trim() || updateMutation.isPending}
                onClick={() =>
                  updateMutation.mutate({ id: editingId, name: editName.trim(), description: editDescription.trim() })
                }
              >
                {updateMutation.isPending ? "保存中..." : "保存"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Delete confirmation */}
      {pendingDeleteId !== null ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <div className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 shadow-2xl">
            <h3 className="text-base font-semibold">确认删除项目</h3>
            <p className="mt-2 text-sm leading-6 text-[hsl(var(--muted-foreground))]">删除后将移除该项目及其所有数据，此操作不可撤销。</p>
            <div className="mt-6 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setPendingDeleteId(null)}
              >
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
          </div>
        </div>
      ) : null}
    </div>
  )
}
