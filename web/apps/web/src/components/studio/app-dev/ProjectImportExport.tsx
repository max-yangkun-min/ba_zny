import { Check, ChevronRight, Download, Folder, FolderOpen, Loader2, X } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { apiFetchResponse, getBaseUrl } from "@/agent"
import { AGENT_BOARD_API } from "@/components/agent-board/api/base"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"

export function resolveExportDownloadUrl(token: string): string {
  return `${getBaseUrl()}${AGENT_BOARD_API}/projects/export/download/${encodeURIComponent(token)}`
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
    apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/workspace-dirs?parent=${encodeURIComponent(dir.path)}`)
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

async function previewImport(file: File, signal: AbortSignal): Promise<ImportPreview> {
  const formData = new FormData()
  formData.append("file", file)
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/import/preview`, { method: "POST", body: formData, signal })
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
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/import`, { method: "POST", body: formData })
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

export function resolveImportProjectFolder(originalPath: string, projectName: string): string {
  const normalized = normalizeContainerPath(originalPath.trim())
  if (normalized.startsWith("/root/") && normalized.slice("/root/".length)) {
    return normalized.slice("/root/".length)
  }
  return nameToFolderName(projectName) || "imported-project"
}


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

  useEffect(() => {
    let cancelled = false
    setLoadingDirs(true)
    apiFetchResponse(`${AGENT_BOARD_API}/projects/${project.id}/workspace-dirs?parent=/root`)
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
      const url = `${AGENT_BOARD_API}/projects/${project.id}/export?${params}`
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

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !exporting) onClose() }}>
      <DialogContent
        showCloseButton={false}
        className="w-full max-w-[500px] p-8"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={exporting}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <DialogTitle className="text-2xl font-semibold tracking-normal text-foreground">导出完整项目</DialogTitle>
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
      </DialogContent>
    </Dialog>
  )
}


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

export function isProjectArchiveFilename(filename: string): boolean {
  return /\.(?:tar\.gz|tgz)$/i.test(filename)
}

export function ProjectArchiveImport({
  file,
  onClose,
  onImported,
  onBusyChange,
}: {
  file: File
  onClose: () => void
  onImported: (projectId: number) => void | Promise<void>
  onBusyChange: (busy: boolean) => void
}) {
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState("")
  const [dirTargets, setDirTargets] = useState<Record<string, string>>({})
  const [existsMap, setExistsMap] = useState<Record<string, boolean>>({})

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

  useEffect(() => {
    let active = true
    const timer = setTimeout(() => {
      for (const [key, target] of Object.entries(dirTargets)) {
        const folder = target.trim()
        if (!folder) continue
        apiFetchResponse(`${AGENT_BOARD_API}/projects/check-path?path=${encodeURIComponent(`/root/${folder}`)}`)
          .then((response) => response.json())
          .then((data: { exists: boolean }) => {
            if (active) setExistsMap((previous) => ({ ...previous, [key]: data.exists }))
          })
          .catch(() => {})
      }
    }, 300)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [dirTargets])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    onBusyChange(true)
    const loadPreview = async () => {
      try {
        const nextPreview = await previewImport(file, signal)
        if (signal.aborted) return
        const defaults: Record<string, string> = {
          [PROJECT_FILES_KEY]: resolveImportProjectFolder(nextPreview.original_dir_path, nextPreview.project_name),
        }
        for (const [index, dirName] of nextPreview.workspace_dirs.entries()) {
          if (isProjectWorkspaceDir(nextPreview, dirName, index)) continue
          const originalPath = nextPreview.workspace_paths?.[index] ?? ""
          defaults[dirName] = originalPath.startsWith("/root/") ? originalPath.slice(6) : dirName
        }
        setPreview(nextPreview)
        setDirTargets(defaults)
      } catch (reason) {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : "预览失败")
      } finally {
        if (!signal.aborted) {
          setLoading(false)
          onBusyChange(false)
        }
      }
    }
    void Promise.resolve().then(() => {
      if (!signal.aborted) return loadPreview()
    })
    return () => controller.abort()
  }, [file, onBusyChange])

  const projectDirPath = dirTargets[PROJECT_FILES_KEY]?.trim() ?? ""

  const handleImport = async () => {
    if (!file || !projectDirPath) return
    setImporting(true)
    onBusyChange(true)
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
    } finally {
      setImporting(false)
      onBusyChange(false)
    }
  }

  const busy = loading || importing

  return (
    <>
      {loading && (
        <output className="text-sm text-muted-foreground">正在读取文件…</output>
      )}
      {preview ? (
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
                          onChange={(event) => {
                            const target = event.target.value
                            setDirTargets((prev) => ({ ...prev, [entry.key]: target }))
                            setExistsMap((prev) => ({ ...prev, [entry.key]: false }))
                          }}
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
        </div>
      ) : null}
      {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
      <ProjectImportFooter
        busy={busy}
        submitting={importing}
        disabled={!preview || !projectDirPath}
        label="确认导入"
        onClose={onClose}
        onSubmit={() => void handleImport()}
      />
    </>
  )
}

export function ProjectImportFooter({
  busy,
  submitting,
  disabled,
  label,
  onClose,
  onSubmit,
}: {
  busy: boolean
  submitting: boolean
  disabled: boolean
  label: string
  onClose: () => void
  onSubmit: () => void
}) {
  return (
    <div className="mt-6 flex justify-end gap-2">
      <button
        type="button"
        className="rounded-[12px] border border-border px-4 py-2 text-sm font-semibold text-muted-foreground hover:bg-accent"
        onClick={onClose}
        disabled={busy}
      >
        取消
      </button>
      <button
        type="button"
        className="inline-flex items-center gap-2 rounded-[12px] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
        onClick={onSubmit}
        disabled={busy || disabled}
      >
        {submitting ? <Loader2 className="animate-spin" size={16} /> : null}
        {label}
      </button>
    </div>
  )
}
