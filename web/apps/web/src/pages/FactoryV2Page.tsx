import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, ChevronRight, Folder, FolderOpen, Loader2, Pencil, Trash2, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"

const API = "/api/factory-v2"

// ── Types & API helpers ────────────────────────────────────────────────────

interface FactoryV2Project {
  id: number
  name: string
  description: string
  dir_path: string
  create_mode: string
  gitea_repo: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
}

interface DirEntry {
  name: string
  path: string
  is_dir: boolean
}

async function fetchProjects(): Promise<FactoryV2Project[]> {
  const resp = await fetch(`${API}/projects`)
  if (!resp.ok) throw new Error("Failed to load projects")
  return resp.json()
}

interface CreatePayload {
  name: string
  description: string
  dir_path: string
  create_mode: string
  gitea_repo?: string
}

async function createProject(payload: CreatePayload): Promise<FactoryV2Project> {
  const resp = await fetch(`${API}/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: "创建失败" }))
    throw new Error(err.detail ?? "创建失败")
  }
  return resp.json()
}

async function updateProject(id: number, payload: { name: string; description: string }): Promise<void> {
  const resp = await fetch(`${API}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update project")
}

async function deleteProject(id: number): Promise<void> {
  const resp = await fetch(`${API}/projects/${id}`, { method: "DELETE" })
  if (!resp.ok) throw new Error("Failed to delete project")
}

async function listDir(dirPath: string): Promise<DirEntry[]> {
  const resp = await fetch(`${API}/ls/${encodeURIComponent(dirPath)}`)
  if (!resp.ok) return []
  return resp.json()
}

interface ValidateRepoResult {
  ok: boolean
  error: string
  repo_name: string
}

async function validateRepo(repoUrl: string): Promise<ValidateRepoResult> {
  const resp = await fetch(`${API}/validate-repo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo_url: repoUrl }),
  })
  if (!resp.ok) return { ok: false, error: "请求失败", repo_name: "" }
  return resp.json()
}

// ── Shared constants ───────────────────────────────────────────────────────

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

function nameToFolderName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\w\u4e00-\u9fff-]/g, "")
    .slice(0, 60)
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
    queryKey: ["factory-v2", "ls", browsePath],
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

/** Hook: query the dir listing for a path to check if a child name exists. */
function useDirConflict(parentDir: string, childName: string): boolean {
  const dirQuery = useQuery({
    queryKey: ["factory-v2", "ls", parentDir],
    queryFn: () => listDir(parentDir),
  })
  return useMemo(
    () => !!childName && (dirQuery.data ?? []).some((e) => e.name === childName),
    [childName, dirQuery.data],
  )
}

// ── Create dialog: blank ───────────────────────────────────────────────────

function CreateBlankDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (p: FactoryV2Project) => void
}) {
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [parentDir, setParentDir] = useState("/root")
  const [folderName, setFolderName] = useState("")
  const [folderEdited, setFolderEdited] = useState(false)
  const [error, setError] = useState("")

  const autoFolder = useMemo(() => nameToFolderName(name), [name])
  const effectiveFolder = folderEdited ? folderName : autoFolder
  const fullPath = `${parentDir}/${effectiveFolder}`

  // Conflict: check if effectiveFolder already exists in parentDir's listing (same query, react-query dedupes)
  const conflict = useDirConflict(parentDir, effectiveFolder)

  const createMutation = useMutation({
    mutationFn: createProject,
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })

  const canSubmit = name.trim().length > 0 && effectiveFolder.length > 0 && !conflict && !createMutation.isPending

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

        <div>
          <span className={labelClass}>选择存放位置</span>
          <DirPicker
            currentPath={parentDir}
            onSelect={setParentDir}
            folderSuffix={effectiveFolder}
            onFolderSuffixChange={(v) => {
              setFolderEdited(true)
              setFolderName(v)
            }}
            onBrowseChange={setParentDir}
          />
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
              dir_path: fullPath,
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
  onCreated: (p: FactoryV2Project) => void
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

  const canSubmit = name.trim().length > 0 && selectedDir.length > 0 && !createMutation.isPending

  return (
    <DialogShell title="从本地目录新建" onClose={onClose}>
      <div className="grid gap-4">
        <div>
          <span className={labelClass}>选择已有目录</span>
          <DirPicker currentPath="/root" onSelect={handleDirSelect} />
          {selectedDir ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-[hsl(var(--primary))]">
              <FolderOpen size={13} />
              {selectedDir}
            </p>
          ) : null}
        </div>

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
              dir_path: selectedDir,
              create_mode: "local",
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

function CloneLocationPicker({
  parentDir,
  onParentDirChange,
  fullPath,
}: {
  parentDir: string
  onParentDirChange: (path: string) => void
  fullPath: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button
        type="button"
        className="flex w-full items-center justify-between rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--muted))]/50"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="text-[hsl(var(--muted-foreground))]">
          克隆到: <span className="font-medium text-[hsl(var(--foreground))]">{fullPath}</span>
        </span>
        <ChevronRight
          size={14}
          className={`text-[hsl(var(--muted-foreground))] transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open ? (
        <div className="mt-2">
          <DirPicker currentPath={parentDir} onSelect={onParentDirChange} />
        </div>
      ) : null}
    </div>
  )
}

// ── Create dialog: gitea ───────────────────────────────────────────────────

function looksLikeRepoUrl(url: string): boolean {
  const s = url.trim()
  return /^https?:\/\/.+\/.+/.test(s) || /^git@.+:.+/.test(s) || /^ssh:\/\/.+\/.+/.test(s)
}

function CreateGiteaDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (p: FactoryV2Project) => void
}) {
  const [repoUrl, setRepoUrl] = useState("")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [parentDir, setParentDir] = useState("/root")
  const [error, setError] = useState("")
  const [repoStatus, setRepoStatus] = useState<"idle" | "checking" | "ok" | "error">("idle")
  const [repoError, setRepoError] = useState("")
  const [lastCheckedUrl, setLastCheckedUrl] = useState("")
  const nameSetByValidation = useRef(false)

  // Auto-validate with debounce when URL looks like a repo address
  useEffect(() => {
    const trimmed = repoUrl.trim()
    if (!looksLikeRepoUrl(trimmed) || trimmed === lastCheckedUrl) return
    setRepoStatus("idle")
    const timer = setTimeout(() => {
      setRepoStatus("checking")
      setRepoError("")
      void validateRepo(trimmed).then(
        (result) => {
          setLastCheckedUrl(trimmed)
          if (result.ok) {
            setRepoStatus("ok")
            setRepoError("")
            if (result.repo_name && (!name || nameSetByValidation.current)) {
              setName(result.repo_name)
              nameSetByValidation.current = true
            }
          } else {
            setRepoStatus("error")
            setRepoError(result.error)
          }
        },
        () => {
          setLastCheckedUrl(trimmed)
          setRepoStatus("error")
          setRepoError("验证请求失败")
        },
      )
    }, 600)
    return () => clearTimeout(timer)
  }, [repoUrl, lastCheckedUrl, name])

  const repoName = useMemo(() => {
    const trimmed = repoUrl.trim()
    const m = trimmed.match(/[/:]([^/]+?)(?:\.git)?$/)
    return m?.[1] ?? ""
  }, [repoUrl])

  const fullPath = `${parentDir}/${repoName || "repo"}`

  const urlChanged = repoUrl.trim() !== lastCheckedUrl
  const showStatus = !urlChanged ? repoStatus : repoStatus === "checking" ? "checking" : "idle"

  const createMutation = useMutation({
    mutationFn: createProject,
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })

  const canSubmit = name.trim().length > 0 && showStatus === "ok" && !createMutation.isPending

  return (
    <DialogShell title="从 Gitea repo 新建" onClose={onClose}>
      <div className="grid gap-4">
        <label className="block">
          <span className={labelClass}>项目名称</span>
          <input
            className={inputClass}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              nameSetByValidation.current = false
            }}
            placeholder="从仓库名自动填充"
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
          <span className={labelClass}>仓库地址</span>
          <input
            className={inputClass}
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="http://192.168.130.23:3000/org/repo.git 或 git@host:org/repo.git"
          />
          {showStatus === "checking" ? (
            <p className="mt-1.5 flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={13} className="animate-spin" />
              验证中...
            </p>
          ) : null}
          {showStatus === "ok" ? (
            <p className="mt-1.5 flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
              <Check size={13} />
              仓库可访问
            </p>
          ) : null}
          {showStatus === "error" ? (
            <p className="mt-1.5 text-xs text-[hsl(var(--destructive))]">{repoError}</p>
          ) : null}
        </div>

        <CloneLocationPicker
          parentDir={parentDir}
          onParentDirChange={setParentDir}
          fullPath={fullPath}
        />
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
              dir_path: fullPath,
              create_mode: "gitea",
              gitea_repo: repoUrl.trim(),
            })
          }
        >
          {createMutation.isPending ? "克隆并创建..." : "确认创建"}
        </button>
      </div>
    </DialogShell>
  )
}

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

type CreateMode = "blank" | "local" | "gitea" | null

export function FactoryV2Page() {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const [createMode, setCreateMode] = useState<CreateMode>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)

  const projectsQuery = useQuery({
    queryKey: ["factory-v2", "projects"],
    queryFn: fetchProjects,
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

  const handleCreated = useCallback(
    (created: FactoryV2Project) => {
      setCreateMode(null)
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "projects"] })
      navigate(`/factory-v2/${created.id}`)
    },
    [queryClient, navigate],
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
        <div className="pb-1">
          <p className="text-xs font-extrabold uppercase tracking-wide text-[hsl(var(--primary))]">Project Entry</p>
          <h1 className="mt-1 text-3xl font-extrabold leading-tight">项目入口</h1>
          <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">选择已有项目，或创建后进入当前项目工作台。</p>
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
            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setCreateMode("blank")}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-[hsl(var(--primary))] text-sm font-extrabold text-[hsl(var(--primary-foreground))]">+</span>
                <span className="rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-2 py-0.5 text-xs font-semibold text-[hsl(var(--primary))]">新目录</span>
              </div>
              <p className="text-base font-extrabold">完全新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">创建本地目录、初始化模板、生成首个对话。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">Golden Path</span>
              </div>
            </button>

            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setCreateMode("local")}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-amber-500 text-sm font-extrabold text-white dark:bg-amber-400 dark:text-black">D</span>
                <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-400">选择目录</span>
              </div>
              <p className="text-base font-extrabold">从本地目录新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">扫描已有代码结构，补齐项目索引和会话上下文。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">保留现有代码</span>
              </div>
            </button>

            <button
              type="button"
              className="flex min-h-[132px] flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition hover:-translate-y-px hover:border-[hsl(var(--primary))]/60 hover:shadow-lg"
              onClick={() => setCreateMode("gitea")}
            >
              <div className="mb-3.5 flex items-center justify-between gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-violet-600 text-sm font-extrabold text-white dark:bg-violet-500">G</span>
                <span className="rounded-full border border-violet-500/25 bg-violet-500/10 px-2 py-0.5 text-xs font-semibold text-violet-700 dark:text-violet-400">P2</span>
              </div>
              <p className="text-base font-extrabold">从 Gitea repo 新建</p>
              <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">克隆远端仓库到本地目录，自动关联 repo。</p>
              <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
                <span className="rounded-full border border-violet-500/25 bg-violet-500/10 px-2 py-0.5 text-xs font-semibold text-violet-700 dark:text-violet-400">clone</span>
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
            {projectsQuery.isLoading ? <p className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</p> : null}
            {projectsQuery.isError ? <p className="text-sm text-[hsl(var(--destructive))]">加载失败，请稍后重试。</p> : null}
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
                      <span className={`grid h-8 w-8 place-items-center rounded-lg text-sm font-extrabold ${color}`}>
                        {initial}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${status.className}`}>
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

      {/* Create dialogs */}
      {createMode === "blank" ? <CreateBlankDialog onClose={() => setCreateMode(null)} onCreated={handleCreated} /> : null}
      {createMode === "local" ? <CreateLocalDialog onClose={() => setCreateMode(null)} onCreated={handleCreated} /> : null}
      {createMode === "gitea" ? <CreateGiteaDialog onClose={() => setCreateMode(null)} onCreated={handleCreated} /> : null}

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
    </div>
  )
}
