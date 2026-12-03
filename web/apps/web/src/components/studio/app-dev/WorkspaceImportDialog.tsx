import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@blade-hq/ui/composites/dropdown-menu"
import { apiFetchResponse } from "@/agent"
import { AGENT_BOARD_API } from "@/components/agent-board/api/base"
import { queryKeys } from "@/lib/query-keys"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Folder, FolderOpen, GitBranch, Loader2, Upload, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { isProjectArchiveFilename, ProjectArchiveImport, ProjectImportFooter } from "./ProjectImportExport"
import { collectDroppedFiles } from "./upload-files"
import {
  folderUploadPath,
  formatProjectUploadSize,
  isReservedFolderUploadPath,
  MAX_PROJECT_UPLOAD_FILES,
  MAX_PROJECT_UPLOAD_FILE_SIZE,
} from "./project-upload"

type WorkspaceImportMode = "upload" | "git" | "cloud"

const IMPORT_SOURCES = [
  { value: "upload", label: "上传本地项目", Icon: Upload },
  { value: "git", label: "从 Git 地址导入", Icon: GitBranch },
  { value: "cloud", label: "选择云电脑文件夹", Icon: FolderOpen },
] as const

interface DirectoryEntry {
  name: string
  path: string
  is_dir: boolean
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

function joinWorkspacePath(parent: string, child: string): string {
  return `${parent.replace(/\/+$/, "")}/${child}`
}

export function workspacePathSegments(browsePath: string): Array<{ label: string; path: string }> {
  const result = [{ label: "Home", path: "/root" }]
  if (!browsePath.startsWith("/root/")) return result
  let path = "/root"
  for (const part of browsePath.slice("/root/".length).split("/").filter(Boolean)) {
    path = joinWorkspacePath(path, part)
    result.push({ label: part, path })
  }
  return result
}

export function localProjectSelection(files: File[]): "folder" | "archive" | null {
  const paths = files.map((file) => (file.webkitRelativePath || file.name).replaceAll("\\", "/"))
  if (files.length === 1 && !paths[0].includes("/") && isProjectArchiveFilename(files[0].name)) {
    return "archive"
  }
  const folderRoots = new Set(paths.map((path) => path.split("/")[0]))
  return folderRoots.size === 1 && paths.every((path) => path.includes("/")) ? "folder" : null
}

export function WorkspaceImportDialog({
  initialMode = "upload",
  compact = false,
  onClose,
  onImported,
  onArchiveImported,
}: {
  initialMode?: WorkspaceImportMode
  compact?: boolean
  onClose: () => void
  onArchiveImported: (projectId: number) => void | Promise<void>
  onImported: (project: ImportedWorkspaceProject, mode: WorkspaceImportMode) => void | Promise<void>
}) {
  const [mode, setMode] = useState<WorkspaceImportMode>(initialMode)
  const [archiveFile, setArchiveFile] = useState<File | null>(null)
  const [selectionId, setSelectionId] = useState(0)
  const [browsePath, setBrowsePath] = useState("/root")
  const [repoUrl, setRepoUrl] = useState("")
  const [folderFiles, setFolderFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const folderInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const directories = useQuery({
    queryKey: queryKeys.appDev.importDirectories(browsePath),
    queryFn: () => listDirectories(browsePath),
    enabled: (mode === "cloud" || mode === "git") && Boolean(browsePath),
  })
  const breadcrumbSegments = useMemo(
    () => workspacePathSegments(browsePath),
    [browsePath],
  )
  const cloneFolder = repositoryFolder(repoUrl)
  const cloneTarget =
    cloneFolder && browsePath ? joinWorkspacePath(browsePath, cloneFolder) : ""
  const uploadEntries = useMemo(
    () =>
      folderFiles
        .map((file) => ({
          file,
          path: folderUploadPath(file.webkitRelativePath || file.name, file.name),
        }))
        .filter((entry) => entry.path && !isReservedFolderUploadPath(entry.path)),
    [folderFiles],
  )
  const skippedUploadCount = folderFiles.length - uploadEntries.length
  const uploadFolderName = (folderFiles[0]?.webkitRelativePath || folderFiles[0]?.name || "").split(/[\\/]/, 1)[0]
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

  const selectUpload = (files: File[]) => {
    if (files.length === 0) {
      setError("所选文件夹没有可上传的文件")
      return
    }
    const selection = localProjectSelection(files)
    if (selection === "archive") {
      setFolderFiles([])
      setArchiveFile(files[0])
      setSelectionId((id) => id + 1)
      setError("")
    } else if (selection === "folder") {
      setArchiveFile(null)
      setFolderFiles(files)
      setError("")
    } else {
      setError("请选择一个文件夹或一个可导入的项目文件")
    }
  }

  const selectMode = (nextMode: WorkspaceImportMode) => {
    if (nextMode === mode) return
    setMode(nextMode)
    setArchiveFile(null)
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
        className={`w-[calc(100%-1rem)] max-h-[90dvh] max-w-[620px] sm:w-[calc(100%-2rem)] overflow-y-auto ${compact ? "factory-import-dialog-compact" : ""}`}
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
          选择要导入的项目来源。
        </p>

        <div className="mt-5 grid grid-cols-1 gap-1 rounded-[12px] bg-muted p-1 min-[440px]:grid-cols-3 sm:gap-2">
          {IMPORT_SOURCES.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              className={`flex items-center justify-center gap-1 whitespace-nowrap rounded-[8px] px-1 py-2 text-xs font-semibold md:gap-2 md:px-2 md:text-sm ${mode === value ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              disabled={submitting}
              onClick={() => selectMode(value)}
            >
              <Icon size={16} className="shrink-0" />
              <span>{label}</span>
            </button>
          ))}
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
              aria-label="选择文件夹"
              type="file"
              multiple
              className="hidden"
              // @ts-expect-error -- webkitdirectory is supported by the Chromium deployment target.
              webkitdirectory=""
              onChange={(event) => {
                if (event.target.files?.length) selectUpload(Array.from(event.target.files))
                event.target.value = ""
              }}
            />
            <input
              ref={fileInputRef}
              aria-label="选择文件"
              type="file"
              className="hidden"
              onChange={(event) => {
                if (event.target.files?.length) selectUpload(Array.from(event.target.files))
                event.target.value = ""
              }}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={submitting}
                  className="flex h-[210px] w-full flex-col items-center justify-center rounded-[12px] border border-dashed border-border bg-background px-6 text-center transition hover:border-primary hover:bg-muted/40 disabled:opacity-70"
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={async (event) => {
                    event.preventDefault()
                    if (submitting) return
                    setSubmitting(true)
                    try {
                      selectUpload(await collectDroppedFiles(event.dataTransfer))
                    } catch {
                      setError("无法读取拖入的内容，请重新选择")
                    } finally {
                      setSubmitting(false)
                    }
                  }}
                >
                  <span className="grid h-11 w-11 place-items-center rounded-[12px] bg-primary/10 text-primary">
                    <Upload size={22} />
                  </span>
                  <span className="mt-3 max-w-full truncate text-sm font-semibold text-foreground">
                    {archiveFile?.name || uploadFolderName || "上传本地项目"}
                  </span>
                  <span className="mt-1 text-xs text-muted-foreground">
                    {folderFiles.length > 0
                      ? `${uploadEntries.length} 个文件，共 ${formatProjectUploadSize(uploadSize)} · 点击重新选择`
                      : archiveFile ? "点击重新选择" : "点击选择或拖入文件夹或文件"}
                  </span>
                  {skippedUploadCount > 0 && (
                    <span className="mt-1 text-xs text-muted-foreground">
                      已忽略 {skippedUploadCount} 个平台保留目录中的文件
                    </span>
                  )}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => folderInputRef.current?.click()}>选择文件夹</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>选择文件</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : (
        <div className="mt-5 overflow-hidden rounded-[12px] border border-border bg-background">
          <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2 text-xs">
            {breadcrumbSegments.map((segment, index) => (
              <span key={segment.path} className="flex items-center gap-1">
                {index ? (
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
            {directories.isLoading ? (
              <div className="grid h-full place-items-center text-muted-foreground">
                <Loader2 className="animate-spin" size={20} />
              </div>
            ) : directories.isError ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-sm">
                <p className="text-destructive">
                  无法读取此文件夹
                </p>
                <button
                  type="button"
                  className="rounded-[8px] border border-border px-3 py-1.5 font-semibold text-foreground hover:bg-accent"
                  onClick={() =>
                    void directories.refetch()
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

        {mode === "upload" && archiveFile && (
          <ProjectArchiveImport
            key={selectionId}
            file={archiveFile}
            onClose={onClose}
            onImported={onArchiveImported}
            onBusyChange={setSubmitting}
          />
        )}

        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}

        {!archiveFile && (
          <>
            <div className="mt-3 rounded-[12px] bg-muted px-3 py-2 text-sm text-foreground">
              {mode === "cloud"
                ? `将直接在 ${browsePath} 中工作`
                : mode === "upload"
                  ? uploadValidationError ||
                    (uploadEntries.length > 0
                      ? "会上传文件夹内容，并在云电脑中创建新项目"
                      : "请选择需要上传的本地文件夹或可导入的项目文件")
                  : cloneTarget
                    ? `会自动克隆到 ${cloneTarget}`
                    : "填写 Git 地址后会显示最终项目路径"}
            </div>

            <ProjectImportFooter
              busy={submitting}
              submitting={submitting}
              disabled={
                (mode !== "upload" && (!browsePath || directories.isError)) ||
                (mode === "upload" && (!uploadEntries.length || Boolean(uploadValidationError))) ||
                (mode === "git" && !cloneFolder)
              }
              label={mode === "cloud" ? "使用此文件夹" : mode === "upload" ? "上传并导入" : "开始导入"}
              onClose={onClose}
              onSubmit={() => void submit()}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
