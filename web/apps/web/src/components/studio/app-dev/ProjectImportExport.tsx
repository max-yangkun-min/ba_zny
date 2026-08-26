import { Check, ChevronRight, Download, Folder, FolderOpen, Loader2, Upload, X } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { apiFetchResponse, getBaseUrl } from "@/agent"

const API = "/api/agent-board"

export function resolveExportDownloadUrl(token: string): string {
  return `${getBaseUrl()}${API}/projects/export/download/${encodeURIComponent(token)}`
}

interface WorkspaceDir {
  name: string
  path: string
  is_project_root: boolean
}

interface ImportPreview {
  project_name: string
  description: string
  original_dir_path: string
  include_sessions: boolean
  session_count: number
  task_count: number
  agent_config_count: number
  workspace_dirs: string[]
  workspace_paths: string[]
}

// ── Directory Tree Node ──────────────────────────────────────────────────

function DirTreeNode({
  dir,
  depth,
  projectId,
  selectedPaths,
  onToggleSelect,
  disabled,
}: {
  dir: WorkspaceDir
  depth: number
  projectId: number
  selectedPaths: Set<string>
  onToggleSelect: (path: string) => void
  disabled: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<WorkspaceDir[] | null>(null)
  const [loading, setLoading] = useState(false)
  const isSelected = selectedPaths.has(dir.path)
  const isProjectRoot = dir.is_project_root
  const selectionDisabled = disabled || isProjectRoot

  const loadChildren = useCallback(() => {
    if (children !== null) return
    setLoading(true)
    apiFetchResponse(`${API}/projects/${projectId}/workspace-dirs?parent=${encodeURIComponent(dir.path)}`)
      .then((r) => r.json())
      .then((data: { dirs: WorkspaceDir[] }) => setChildren(data.dirs))
      .catch(() => setChildren([]))
      .finally(() => setLoading(false))
  }, [projectId, dir.path, children])

  const handleExpand = useCallback(() => {
    const next = !expanded
    setExpanded(next)
    if (next) loadChildren()
  }, [expanded, loadChildren])

  return (
    <div>
      <div
        className="flex items-center gap-1 rounded-[8px] py-1 pr-2 text-sm hover:bg-accent"
        style={{ paddingLeft: `${depth * 16 + 4}px` }}
      >
        <button
          type="button"
          onClick={handleExpand}
          className="grid h-5 w-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
        >
          {loading ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <ChevronRight
              size={14}
              className={`transition-transform ${expanded ? "rotate-90" : ""}`}
            />
          )}
        </button>
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleSelect(dir.path)}
            disabled={selectionDisabled}
            className="h-3.5 w-3.5 shrink-0 rounded border-input"
          />
          {expanded ? (
            <FolderOpen size={14} className="shrink-0 text-muted-foreground" />
          ) : (
            <Folder size={14} className="shrink-0 text-muted-foreground" />
          )}
          <span className="truncate text-secondary-foreground">{dir.name}</span>
          {dir.is_project_root ? (
            <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
              项目根目录
            </span>
          ) : null}
        </label>
      </div>
      {expanded && children && children.length > 0 ? (
        <div>
          {children.map((child) => (
            <DirTreeNode
              key={child.path}
              dir={child}
              depth={depth + 1}
              projectId={projectId}
              selectedPaths={selectedPaths}
              onToggleSelect={onToggleSelect}
              disabled={selectionDisabled}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

async function previewImport(file: File): Promise<ImportPreview> {
  const formData = new FormData()
  formData.append("file", file)
  const resp = await apiFetchResponse(`${API}/projects/import/preview`, { method: "POST", body: formData })
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: "预览失败" }))
    throw new Error(err.detail ?? "预览失败")
  }
  return resp.json()
}

async function executeImport(
  file: File,
  dirPath: string,
  wsDirMapping?: Record<string, string>,
): Promise<{ project_id: number }> {
  const formData = new FormData()
  formData.append("file", file)
  formData.append("workspace_path", dirPath)
  if (wsDirMapping && Object.keys(wsDirMapping).length > 0) {
    formData.append("workspace_dir_mapping", JSON.stringify(wsDirMapping))
  }
  const resp = await apiFetchResponse(`${API}/projects/import`, { method: "POST", body: formData })
  if (!resp.ok) {
    const text = await resp.text()
    let detail = "导入失败"
    try {
      const parsed = JSON.parse(text)
      detail = parsed.detail ?? text
    } catch {
      if (text) detail = text
    }
    throw new Error(detail)
  }
  return resp.json()
}

function nameToFolderName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\w一-鿿-]/g, "")
    .slice(0, 60)
}

/** Prefer the archive's recorded project directory when it is a user path. */
export function resolveImportProjectFolder(originalPath: string, projectName: string): string {
  const normalized = normalizeContainerPath(originalPath.trim())
  if (normalized.startsWith("/root/") && normalized.slice("/root/".length)) {
    return normalized.slice("/root/".length)
  }
  return nameToFolderName(projectName) || "imported-project"
}

// ── Export Dialog ──────────────────────────────────────────────────────────

interface ExportProgress {
  step: string
  message: string
  file_count?: number
  current?: number
  total?: number
  skipped_count?: number
}

export function ExportProjectDialog({
  project,
  onClose,
}: {
  project: { id: number; name: string }
  onClose: () => void
}) {
  const [includeSessions, setIncludeSessions] = useState(true)
  const [progress, setProgress] = useState<ExportProgress[]>([])
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState("")
  const [skippedCount, setSkippedCount] = useState(0)
  const [rootDirs, setRootDirs] = useState<WorkspaceDir[]>([])
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [loadingDirs, setLoadingDirs] = useState(false)

  // 加载根目录列表，默认选中项目根目录
  useEffect(() => {
    let cancelled = false
    setLoadingDirs(true)
    apiFetchResponse(`${API}/projects/${project.id}/workspace-dirs?parent=/root`)
      .then((r) => r.json())
      .then((data: { dirs: WorkspaceDir[] }) => {
        if (cancelled) return
        setRootDirs(data.dirs)
        setSelectedPaths(new Set())
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDirs(false)
      })
    return () => {
      cancelled = true
    }
  }, [project.id])

  const togglePath = useCallback((path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const startExport = useCallback(async () => {
    setExporting(true)
    setError("")
    setProgress([])

    try {
      const params = new URLSearchParams()
      params.set("include_sessions", String(includeSessions))
      if (selectedPaths.size > 0) {
        params.set("workspace_paths", [...selectedPaths].join(","))
      }
      const url = `${API}/projects/${project.id}/export?${params}`
      const resp = await apiFetchResponse(url, { headers: { Accept: "text/event-stream" } })
      if (!resp.ok || !resp.body) {
        setError("导出请求失败")
        setExporting(false)
        return
      }

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      const handleEvent = (block: string): boolean => {
        let eventType = ""
        let dataLine = ""
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) eventType = line.slice(7).trim()
          else if (line.startsWith("data: ")) dataLine = line.slice(6)
        }
        if (!eventType || !dataLine) return false
        try {
          const data = JSON.parse(dataLine)
          if (eventType === "progress") {
            setProgress((prev) => [...prev, data])
          } else if (eventType === "done") {
            const link = document.createElement("a")
            link.href = resolveExportDownloadUrl(data.download_token)
            link.download = data.filename
            document.body.appendChild(link)
            link.click()
            document.body.removeChild(link)
            setExporting(false)
            if (data.skipped_count && data.skipped_count > 0) setSkippedCount(data.skipped_count)
            else onClose()
            return true
          } else if (eventType === "error") {
            setError(data.message || "导出失败")
            setExporting(false)
            return true
          }
        } catch {
          // ignore parse errors
        }
        return false
      }

      while (true) {
        const { done, value } = await reader.read()
        buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done })
        const blocks = buffer.split("\n\n")
        buffer = blocks.pop() ?? ""
        for (const block of blocks) if (handleEvent(block)) return
        if (done) {
          if (buffer && handleEvent(buffer)) return
          break
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "导出失败")
      setExporting(false)
    }
  }, [project.id, includeSessions, selectedPaths, onClose])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !exporting) onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onClose, exporting])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <button type="button" aria-label="关闭" className="absolute inset-0 cursor-default" onClick={exporting ? undefined : onClose} />
      <div className="relative w-full max-w-[500px] rounded-[12px] bg-card p-8 shadow-[var(--swf-shadow-overlay)]">
        <button
          type="button"
          onClick={onClose}
          disabled={exporting}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-foreground">导出完整项目</h2>
        <p className="mt-2 text-base text-muted-foreground">{project.name}</p>

        <div className="mt-6 grid gap-4">
          <label className="flex items-center gap-3 text-base">
            <input
              type="checkbox"
              checked={includeSessions}
              onChange={(e) => setIncludeSessions(e.target.checked)}
              disabled={exporting}
              className="h-4 w-4 rounded border-input"
            />
            <span className="text-foreground">包含会话历史</span>
          </label>
          <p className="text-sm text-muted-foreground">
            {includeSessions ? "将导出所有会话的完整对话记录" : "仅导出项目文件和看板数据"}
          </p>

          {/* 工作空间目录树选择器 */}
          <div className="rounded-[12px] border border-border bg-muted/30 p-4">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-medium text-foreground">选择要导出的工作空间目录</p>
              {selectedPaths.size > 0 ? (
                <span className="text-xs text-muted-foreground">已选 {selectedPaths.size} 个</span>
              ) : null}
            </div>
            {loadingDirs ? (
              <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                <span>加载目录列表...</span>
              </div>
            ) : rootDirs.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">暂无可导出的目录</p>
            ) : (
              <div className="max-h-[220px] overflow-y-auto">
                {rootDirs.map((d) => (
                  <DirTreeNode
                    key={d.path}
                    dir={d}
                    depth={0}
                    projectId={project.id}
                    selectedPaths={selectedPaths}
                    onToggleSelect={togglePath}
                    disabled={exporting}
                  />
                ))}
              </div>
            )}
          </div>

          {progress.length > 0 ? (
            <div className="max-h-[160px] overflow-y-auto rounded-[12px] border border-border bg-muted/30 p-4 text-sm">
              {progress.map((p, i) => (
                <div key={i} className="flex items-center gap-2 py-1">
                  <Check size={14} className="shrink-0 text-[hsl(var(--swf-success))]" />
                  <span className="text-secondary-foreground">{p.message}</span>
                </div>
              ))}
              {exporting ? (
                <div className="flex items-center gap-2 py-1 text-muted-foreground">
                  <Loader2 size={14} className="shrink-0 animate-spin" />
                  <span>处理中...</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {skippedCount > 0 ? (
            <p className="text-sm text-[hsl(var(--swf-warning))]">
              导出已完成，但有 {skippedCount} 个文件无法访问被跳过（常见于依赖目录里的符号链接）。
              详情见导出包内的 <span className="font-mono">export_report.json</span>。
            </p>
          ) : null}

          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={exporting}
            className="h-11 rounded-[8px] border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={exporting}
            onClick={startExport}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-[8px] bg-primary px-6 text-base font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-60"
          >
            {exporting ? <Loader2 size={18} className="animate-spin" /> : <Download size={18} />}
            {exporting ? "导出中..." : "开始导出"}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Import Dialog ─────────────────────────────────────────────────────────

const PROJECT_FILES_KEY = "__project__"

function normalizeContainerPath(path: string): string {
  return path.replace(/\/+$/g, "")
}

function isProjectWorkspaceDir(preview: ImportPreview, dirName: string, index: number): boolean {
  const projectPath = normalizeContainerPath(preview.original_dir_path)
  const originalPath = normalizeContainerPath(preview.workspace_paths?.[index] ?? "")
  if (originalPath && originalPath === projectPath) return true
  return dirName === projectPath.split("/").pop()
}

export function ImportProjectDialog({
  onClose,
  onImported,
}: {
  onClose: () => void
  onImported: (projectId: number) => void | Promise<void>
}) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState("")
  // 统一管理所有目录的目标路径（含项目文件 __project__ 和各 workspace dir）
  const [dirTargets, setDirTargets] = useState<Record<string, string>>({})
  // 各目录的存在检测结果
  const [existsMap, setExistsMap] = useState<Record<string, boolean>>({})

  // 构造统一的目录列表：项目文件 + workspace dirs
  const allDirEntries = preview
    ? [
        {
          key: PROJECT_FILES_KEY,
          label: "项目文件",
          originalPath: preview.original_dir_path,
        },
        ...preview.workspace_dirs
          .map((dirName, idx) => ({ dirName, idx }))
          .filter(({ dirName, idx }) => !isProjectWorkspaceDir(preview, dirName, idx))
          .map(({ dirName, idx }) => ({
            key: dirName,
            label: dirName,
            originalPath: preview.workspace_paths?.[idx] ?? dirName,
          })),
      ]
    : []

  // debounce 检查各目录是否已存在
  useEffect(() => {
    const targets = Object.entries(dirTargets).filter(([, v]) => v.trim())
    if (targets.length === 0) return
    const timer = setTimeout(() => {
      for (const [key, val] of targets) {
        apiFetchResponse(`${API}/projects/check-path?path=${encodeURIComponent(`/root/${val}`)}`)
          .then((r) => r.json())
          .then((data: { exists: boolean }) =>
            setExistsMap((prev) => (prev[key] === data.exists ? prev : { ...prev, [key]: data.exists })),
          )
          .catch(() => {})
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [dirTargets])

  const handleFileSelect = useCallback(async (selectedFile: File) => {
    setFile(selectedFile)
    setError("")
    setLoading(true)
    try {
      const prev = await previewImport(selectedFile)
      setPreview(prev)
      const initFolder = resolveImportProjectFolder(prev.original_dir_path, prev.project_name)
      const defaults: Record<string, string> = { [PROJECT_FILES_KEY]: initFolder }
      for (let i = 0; i < prev.workspace_dirs.length; i++) {
        const dirName = prev.workspace_dirs[i]
        if (isProjectWorkspaceDir(prev, dirName, i)) continue
        const originalPath = prev.workspace_paths?.[i] ?? ""
        defaults[dirName] = originalPath.startsWith("/root/") ? originalPath.slice(6) : dirName
      }
      setDirTargets(defaults)
    } catch (e) {
      setError(e instanceof Error ? e.message : "预览失败")
    } finally {
      setLoading(false)
    }
  }, [])

  const projectDirPath = dirTargets[PROJECT_FILES_KEY]?.trim() ?? ""

  const handleImport = useCallback(async () => {
    if (!file || !projectDirPath) return
    setImporting(true)
    setError("")
    const finalPath = `/root/${projectDirPath}`
    const wsMapping: Record<string, string> = {}
    for (const [key, target] of Object.entries(dirTargets)) {
      if (key !== PROJECT_FILES_KEY && target.trim()) {
        wsMapping[key] = `/root/${target.trim()}`
      }
    }
    try {
      const result = await executeImport(file, finalPath, wsMapping)
      await onImported(result.project_id)
    } catch (e) {
      setError(e instanceof Error ? e.message : "导入失败")
      setImporting(false)
    }
  }, [file, projectDirPath, dirTargets, onImported])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !importing) onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onClose, importing])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <button type="button" aria-label="关闭" className="absolute inset-0 cursor-default" onClick={importing ? undefined : onClose} />
      <div className="relative w-full max-w-[560px] rounded-[12px] bg-card p-8 shadow-[var(--swf-shadow-overlay)]">
        <button
          type="button"
          onClick={onClose}
          disabled={importing}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-foreground">通过完整项目归档创建</h2>

        {!preview ? (
          <>
            <div
              className="mt-6"
              onDragOver={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onDrop={(e) => {
                e.preventDefault()
                e.stopPropagation()
                const f = e.dataTransfer.files[0]
                if (f && !loading) void handleFileSelect(f)
              }}
            >
              <label className="flex cursor-pointer flex-col items-center gap-4 rounded-[12px] border-2 border-dashed border-border bg-muted/30 px-6 py-10 transition hover:border-primary">
                <span className="grid h-14 w-14 place-items-center rounded-[12px] border border-border bg-card text-primary">
                  <Upload size={28} />
                </span>
                <span className="text-base text-muted-foreground">
                  {loading ? "解析归档文件..." : "拖放或点击选择 .tar.gz 导出包"}
                </span>
                <input
                  type="file"
                  accept=".gz,.tgz,application/gzip,application/x-gzip,application/x-compressed-tar"
                  className="hidden"
                  disabled={loading}
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handleFileSelect(f)
                  }}
                />
              </label>
              {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
            </div>
            <div className="mt-7 flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="h-11 rounded-[8px] border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent"
              >
                取消
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="mt-6 grid gap-5">
              <div className="rounded-[12px] border border-border bg-muted/30 p-5">
                <p className="text-lg font-semibold text-foreground">{preview.project_name}</p>
                {preview.description ? (
                  <p className="mt-1.5 text-base text-muted-foreground">{preview.description}</p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2 text-sm">
                  {preview.include_sessions ? (
                    <span className="rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] px-2.5 py-1 text-[hsl(var(--swf-success))]">
                      {preview.session_count} 个会话
                    </span>
                  ) : null}
                  <span className="rounded-[8px] border border-border bg-card px-2.5 py-1 text-muted-foreground">
                    {preview.task_count} 个任务
                  </span>
                </div>
              </div>

              <div className="grid gap-2.5">
                <span className="text-base font-medium text-foreground">项目包含文件目录</span>
                <p className="text-sm text-muted-foreground">请确认每个文件目录的保存位置</p>
                <div className="grid gap-2">
                  {allDirEntries.map((entry) => {
                    const exists = existsMap[entry.key] ?? false
                    return (
                      <div key={entry.key} className="rounded-[12px] border border-border bg-muted/30 px-4 py-3">
                        <p className="mb-2 text-sm text-muted-foreground">
                          原始路径：<span className="font-mono text-secondary-foreground">{entry.originalPath}</span>
                          {entry.key === PROJECT_FILES_KEY ? (
                            <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                              项目文件
                            </span>
                          ) : null}
                        </p>
                        <label className="grid gap-1">
                          <span className="text-xs text-muted-foreground">保存到</span>
                          <div
                            className={`flex items-center gap-0 rounded-[8px] border bg-card px-3 text-sm ${
                              exists
                                ? "border-[hsl(var(--swf-warning)/0.3)] focus-within:border-[hsl(var(--swf-warning)/0.3)]"
                                : "border-input focus-within:border-primary"
                            }`}
                          >
                            <span className="shrink-0 text-muted-foreground">/root/</span>
                            <input
                              value={dirTargets[entry.key] ?? ""}
                              onChange={(e) =>
                                setDirTargets((prev) => ({ ...prev, [entry.key]: e.target.value }))
                              }
                              disabled={importing}
                              className="min-h-9 min-w-0 flex-1 bg-transparent text-foreground outline-none"
                              placeholder={entry.label}
                            />
                          </div>
                          {exists ? (
                            <p className="text-xs text-[hsl(var(--swf-warning))]">该目录已存在，导入将合并到现有内容中</p>
                          ) : null}
                        </label>
                      </div>
                    )
                  })}
                </div>
              </div>

              {error ? <p className="text-sm text-destructive">{error}</p> : null}
            </div>

            <div className="mt-7 flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                disabled={importing}
                className="h-11 rounded-[8px] border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={importing || !projectDirPath}
                onClick={handleImport}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-[8px] bg-primary px-6 text-base font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-60"
              >
                {importing ? <Loader2 size={18} className="animate-spin" /> : <Upload size={18} />}
                {importing ? "导入中..." : "确认导入"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
