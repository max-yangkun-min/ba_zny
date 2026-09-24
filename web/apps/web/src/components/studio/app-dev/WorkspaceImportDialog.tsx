import { apiFetchResponse } from "@/agent"
import { AGENT_BOARD_API } from "@/components/agent-board/api/base"
import { queryKeys } from "@/lib/query-keys"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Folder, FolderOpen, GitBranch, Loader2, Upload, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  folderUploadPath,
  formatProjectUploadSize,
  isReservedFolderUploadPath,
  MAX_PROJECT_UPLOAD_FILES,
  MAX_PROJECT_UPLOAD_FILE_SIZE,
} from "./project-upload"

export type WorkspaceImportMode = "cloud" | "upload" | "git"

interface DirectoryEntry {
  name: string
  path: string
  is_dir: boolean
}

interface WorkspaceRuntime {
  home_path: string
  browse_roots: string[]
}

export interface ImportedWorkspaceProject {
  id: number
  name: string
  workspace_path: string
  initialization_session_id: string
}

async function listDirectories(path: string): Promise<DirectoryEntry[]> {
  const response = await apiFetchResponse(
    `${AGENT_BOARD_API}/ls/${encodeURIComponent(path)}`,
  )
  if (!response.ok) throw new Error("文件夹读取失败")
  const entries = (await response.json()) as DirectoryEntry[]
  return entries.filter((entry) => entry.is_dir && entry.name !== ".blade")
}

export function repositoryFolder(rawUrl: string): string {
  const value = rawUrl.trim()
  if (!value) return ""
  let repositoryPath = value
  if (value.includes("://")) {
    try {
      repositoryPath = new URL(value).pathname
    } catch {
      return ""
    }
  } else {
    repositoryPath = value.split(/[?#]/, 1)[0]
  }
  const tail = repositoryPath.replace(/\/+$/, "").split("/").at(-1) ?? ""
  const name = tail.includes(":") ? tail.slice(tail.lastIndexOf(":") + 1) : tail
  return name.replace(/\.git$/i, "").trim()
}

function joinRuntimePath(parent: string, child: string): string {
  const separator = parent.includes("\\") && !parent.includes("/") ? "\\" : "/"
  return `${parent.replace(/[\\/]+$/, "")}${separator}${child}`
}

export function runtimePathSegments(
  homePath: string,
  browsePath: string,
): Array<{ label: string; path: string }> {
  const windowsPath = homePath.includes("\\") && !homePath.includes("/")
  const separator = windowsPath ? "\\" : "/"
  const trimEnd = (path: string) => {
    if (windowsPath && /^[A-Za-z]:[\\/]?$/.test(path)) return `${path.slice(0, 2)}\\`
    return path.replace(/[\\/]+$/, "") || separator
  }
  const home = trimEnd(homePath)
  const current = trimEnd(browsePath)
  const result = [{ label: "Home", path: home }]
  const comparableHome = windowsPath ? home.toLowerCase() : home
  const comparableCurrent = windowsPath ? current.toLowerCase() : current
  if (comparableCurrent === comparableHome) return result

  const prefix = home.endsWith(separator) ? home : `${home}${separator}`
  const comparablePrefix = windowsPath ? prefix.toLowerCase() : prefix
  if (!comparableCurrent.startsWith(comparablePrefix)) return result

  let path = home
  for (const part of current.slice(prefix.length).split(/[\\/]/).filter(Boolean)) {
    path = joinRuntimePath(path, part)
    result.push({ label: part, path })
  }
  return result
}

export function resolveBrowseRoot(browseRoots: string[], currentRoot: string): string {
  return browseRoots.includes(currentRoot) ? currentRoot : (browseRoots[0] ?? "")
}

export function WorkspaceImportDialog({
  initialMode = "cloud",
  compact = false,
  onClose,
  onImported,
}: {
  initialMode?: WorkspaceImportMode
  compact?: boolean
  onClose: () => void
  /** mode 是用户最终提交时选的那个，不是打开时的初始值。 */
  onImported: (project: ImportedWorkspaceProject, mode: WorkspaceImportMode) => void | Promise<void>
}) {
  const [mode, setMode] = useState<WorkspaceImportMode>(initialMode)
  const [browseRoot, setBrowseRoot] = useState("")
  const [browsePath, setBrowsePath] = useState("")
  const [repoUrl, setRepoUrl] = useState("")
  const [folderFiles, setFolderFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const folderInputRef = useRef<HTMLInputElement>(null)
  const runtime = useQuery({
    queryKey: queryKeys.appDev.workspaceRuntime,
    queryFn: async () => {
      const response = await apiFetchResponse(`${AGENT_BOARD_API}/workspace-runtime`)
      if (!response.ok) throw new Error("无法读取当前工作环境")
      return (await response.json()) as WorkspaceRuntime
    },
    enabled: mode !== "upload",
  })
  useEffect(() => {
    const nextRoot = resolveBrowseRoot(runtime.data?.browse_roots ?? [], browseRoot)
    if (nextRoot && nextRoot !== browseRoot) {
      setBrowseRoot(nextRoot)
      setBrowsePath(nextRoot)
    }
  }, [browseRoot, runtime.data?.browse_roots])
  const directories = useQuery({
    queryKey: queryKeys.appDev.importDirectories(browsePath),
    queryFn: () => listDirectories(browsePath),
    enabled: mode !== "upload" && Boolean(browsePath),
  })
  const segments = useMemo(
    () => runtimePathSegments(browseRoot || runtime.data?.home_path || "", browsePath),
    [browsePath, browseRoot, runtime.data?.home_path],
  )
  const browseRoots = runtime.data?.browse_roots ?? []
  const breadcrumbSegments = browseRoots.length > 1 ? segments.slice(1) : segments
  const cloneFolder = repositoryFolder(repoUrl)
  const cloneTarget =
    cloneFolder && browsePath ? joinRuntimePath(browsePath, cloneFolder) : ""
  const uploadEntries = useMemo(
    () =>
      folderFiles
        .map((file) => ({
          file,
          path: folderUploadPath(file.webkitRelativePath, file.name),
        }))
        .filter((entry) => entry.path && !isReservedFolderUploadPath(entry.path)),
    [folderFiles],
  )
  const skippedUploadCount = folderFiles.length - uploadEntries.length
  const uploadFolderName = folderFiles[0]?.webkitRelativePath.split(/[\\/]/, 1)[0] ?? ""
  const uploadSize = uploadEntries.reduce((total, entry) => total + entry.file.size, 0)
  const oversizedUpload = uploadEntries.find(
    (entry) => entry.file.size > MAX_PROJECT_UPLOAD_FILE_SIZE,
  )
  const uploadValidationError =
    uploadEntries.length > MAX_PROJECT_UPLOAD_FILES
      ? `此文件夹包含 ${uploadEntries.length} 个文件，最多可上传 ${MAX_PROJECT_UPLOAD_FILES} 个`
      : oversizedUpload
        ? `${oversizedUpload.path} 超过 500 MB 单文件限制`
        : folderFiles.length > 0 && uploadEntries.length === 0
          ? "此文件夹没有可上传的文件"
          : ""

  const selectMode = (nextMode: WorkspaceImportMode) => {
    setMode(nextMode)
    setError("")
  }

  const submit = async () => {
    setSubmitting(true)
    setError("")
    try {
      let response: Response
      if (mode === "upload") {
        const formData = new FormData()
        formData.append("description", "")
        formData.append("create_mode", "blank")
        formData.append("import_uploaded_folder", "true")
        for (const entry of uploadEntries) {
          formData.append("files", entry.file, entry.path)
        }
        response = await apiFetchResponse(`${AGENT_BOARD_API}/projects`, {
          method: "POST",
          body: formData,
        })
      } else {
        const path = mode === "cloud" ? "/projects/import-local" : "/projects/import-git"
        const body =
          mode === "cloud"
            ? { workspace_path: browsePath }
            : { repo_url: repoUrl.trim(), parent_path: browsePath }
        response = await apiFetchResponse(`${AGENT_BOARD_API}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      }
      const result = await response.json().catch(() => null)
      if (!response.ok) throw new Error(result?.detail ?? "导入失败")
      await onImported(result as ImportedWorkspaceProject, mode)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "导入失败")
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (nextOpen || submitting) return
        onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className={`w-full max-w-[620px] ${compact ? "factory-import-dialog-compact" : ""}`}
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
        // 文件夹选择/Git 地址/上传内容不该被意外关闭丢掉，onOpenChange 上那层守卫
        // 只挡了 submitting 期间，这里补上填表阶段的保护。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <button
          type="button"
          aria-label="关闭"
          className="absolute right-4 top-4 rounded-[8px] p-2 text-muted-foreground hover:bg-accent"
          onClick={onClose}
          disabled={submitting}
        >
          <X size={18} />
        </button>
        <DialogTitle className="text-xl font-semibold text-foreground">导入已有项目</DialogTitle>
        <p className="mt-1 text-sm text-muted-foreground">
          选择云电脑中的文件夹、上传当前设备中的文件夹，或从 Git 地址导入。
        </p>

        <div className="mt-5 grid grid-cols-3 gap-2 rounded-[12px] bg-muted p-1">
          <button
            type="button"
            className={`rounded-[8px] px-2 py-2 text-sm font-semibold ${mode === "cloud" ? "bg-card text-foreground" : "text-muted-foreground"}`}
            onClick={() => selectMode("cloud")}
          >
            <FolderOpen className="mr-2 inline" size={16} />
            选择云电脑文件夹
          </button>
          <button
            type="button"
            className={`rounded-[8px] px-2 py-2 text-sm font-semibold ${mode === "upload" ? "bg-card text-foreground" : "text-muted-foreground"}`}
            onClick={() => selectMode("upload")}
          >
            <Upload className="mr-2 inline" size={16} />
            上传本地文件夹
          </button>
          <button
            type="button"
            className={`rounded-[8px] px-2 py-2 text-sm font-semibold ${mode === "git" ? "bg-card text-foreground" : "text-muted-foreground"}`}
            onClick={() => selectMode("git")}
          >
            <GitBranch className="mr-2 inline" size={16} />
            从 Git 地址导入
          </button>
        </div>

        {mode === "git" ? (
          <label className="mt-5 block text-sm font-medium text-foreground">
            Git 地址
            <input
              value={repoUrl}
              onChange={(event) => setRepoUrl(event.target.value)}
              placeholder="https://example.com/team/blade-agent.git"
              className="mt-2 w-full rounded-[12px] border border-border bg-background px-3 py-2.5 outline-none"
            />
          </label>
        ) : null}

        {mode === "upload" ? (
          <div className="mt-5">
            <input
              ref={folderInputRef}
              type="file"
              multiple
              className="hidden"
              // @ts-expect-error -- webkitdirectory is supported by the Chromium deployment target.
              webkitdirectory=""
              onChange={(event) => {
                setFolderFiles(Array.from(event.target.files ?? []))
                setError("")
                event.target.value = ""
              }}
            />
            <button
              type="button"
              className="flex h-[210px] w-full flex-col items-center justify-center rounded-[12px] border border-dashed border-border bg-background px-6 text-center transition hover:border-primary hover:bg-muted/40"
              onClick={() => folderInputRef.current?.click()}
            >
              <span className="grid h-11 w-11 place-items-center rounded-[12px] bg-primary/10 text-primary">
                <Upload size={22} />
              </span>
              {folderFiles.length > 0 ? (
                <>
                  <span className="mt-3 max-w-full truncate text-sm font-semibold text-foreground">
                    {uploadFolderName || "已选择文件夹"}
                  </span>
                  <span className="mt-1 text-xs text-muted-foreground">
                    {uploadEntries.length} 个文件，共 {formatProjectUploadSize(uploadSize)} ·
                    点击重新选择
                  </span>
                  {skippedUploadCount > 0 ? (
                    <span className="mt-1 text-xs text-muted-foreground">
                      已忽略 {skippedUploadCount} 个平台保留目录中的文件
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  <span className="mt-3 text-sm font-semibold text-foreground">选择本地文件夹</span>
                  <span className="mt-1 text-xs text-muted-foreground">
                    文件会上传到云电脑并作为新项目打开
                  </span>
                </>
              )}
            </button>
          </div>
        ) : (
        <div className="mt-5 overflow-hidden rounded-[12px] border border-border bg-background">
          <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2 text-xs">
            {browseRoots.length > 1 ? (
              <Select
                value={browseRoot}
                onValueChange={(value) => {
                  setBrowseRoot(value)
                  setBrowsePath(value)
                }}
              >
                <SelectTrigger
                  aria-label="可浏览位置"
                  className="h-auto! max-w-[240px] gap-1 rounded-[8px] border-border bg-background px-2 py-1 text-xs font-medium text-primary dark:bg-background [&_svg]:size-3.5"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {browseRoots.map((root) => (
                    <SelectItem key={root} value={root}>
                      {root === runtime.data?.home_path ? "Home" : root}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            {breadcrumbSegments.map((segment, index) => (
              <span key={segment.path} className="flex items-center gap-1">
                {index || browseRoots.length > 1 ? (
                  <ChevronRight size={12} className="text-muted-foreground" />
                ) : null}
                <button
                  type="button"
                  className="font-medium text-primary hover:underline"
                  onClick={() => setBrowsePath(segment.path)}
                >
                  {segment.label}
                </button>
              </span>
            ))}
          </div>
          <div className="h-[210px] overflow-y-auto p-2">
            {directories.isLoading || runtime.isLoading ? (
              <div className="grid h-full place-items-center text-muted-foreground">
                <Loader2 className="animate-spin" size={20} />
              </div>
            ) : runtime.isError || directories.isError ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-sm">
                <p className="text-destructive">
                  {runtime.isError ? "无法读取当前工作环境" : "无法读取此文件夹"}
                </p>
                <button
                  type="button"
                  className="rounded-[8px] border border-border px-3 py-1.5 font-semibold text-foreground hover:bg-accent"
                  onClick={() =>
                    void (runtime.isError ? runtime.refetch() : directories.refetch())
                  }
                >
                  重试
                </button>
              </div>
            ) : directories.data?.length ? (
              directories.data.map((entry) => (
                <button
                  type="button"
                  key={entry.path}
                  className="flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
                  onClick={() => setBrowsePath(entry.path)}
                >
                  <Folder size={16} className="text-primary" />
                  <span className="truncate">{entry.name}</span>
                </button>
              ))
            ) : (
              <div className="grid h-full place-items-center text-sm text-muted-foreground">
                此文件夹下没有子文件夹
              </div>
            )}
          </div>
        </div>
        )}

        <div className="mt-3 rounded-[12px] bg-muted px-3 py-2 text-sm text-foreground">
          {mode === "cloud"
            ? `将直接在 ${browsePath} 中工作`
            : mode === "upload"
              ? uploadValidationError ||
                (uploadEntries.length > 0
                  ? "会上传文件夹内容，并在云电脑中创建新项目"
                  : "请选择需要上传的本地文件夹")
              : cloneTarget
                ? `会自动克隆到 ${cloneTarget}`
                : "填写 Git 地址后会显示最终项目路径"}
        </div>
        {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-[12px] border border-border px-4 py-2 text-sm font-semibold text-muted-foreground hover:bg-accent"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-2 rounded-[12px] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            onClick={() => void submit()}
            disabled={
              submitting ||
              (mode !== "upload" && (!browsePath || runtime.isError || directories.isError)) ||
              (mode === "upload" && (!uploadEntries.length || Boolean(uploadValidationError))) ||
              (mode === "git" && !cloneFolder)
            }
          >
            {submitting ? <Loader2 className="animate-spin" size={16} /> : null}
            {mode === "cloud" ? "使用此文件夹" : mode === "upload" ? "上传并导入" : "开始导入"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
