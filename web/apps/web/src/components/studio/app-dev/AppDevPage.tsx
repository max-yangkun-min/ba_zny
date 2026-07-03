import {
  apiFetchResponse,
  envBucketsApi,
  resolveEffectiveTheme,
  useAuthStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { HeaderActions } from "@/components/layout/HeaderActions"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Download,
  FileText,
  FolderOpen,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { VersionBadge } from "@/components/layout/VersionBadge"
import { ExportProjectDialog, ImportProjectDialog } from "./ProjectImportExport"
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { toast } from "sonner"
import { useLocation, useRoute } from "wouter"

const APP_DEV_SOLUTION_ID = "app-dev"
const API = "/api/agent-board"
const MAX_PROJECT_UPLOAD_FILES = 1000
const MAX_PROJECT_UPLOAD_FILE_SIZE = 500 * 1024 * 1024

interface AppDevProject {
  id: number
  name: string
  description: string
  dir_path: string
  gitea_repo: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
  initialization_session_id?: string
}

interface AppDevTask {
  id: number
  status: "todo" | "running" | "review" | "done" | "archive"
}

interface AppDevProjectSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

interface UploadedFileEntry {
  key: string
  type: "folder" | "file"
  name: string
  fileCount: number
  size: number
  indices: number[]
}

async function fetchProjects(): Promise<AppDevProject[]> {
  const resp = await apiFetchResponse(`${API}/projects`)
  if (!resp.ok) throw new Error("项目列表加载失败")
  return resp.json()
}

async function fetchProjectTasks(projectId: number): Promise<AppDevTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchProjectSessions(projectId: number): Promise<AppDevProjectSession[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

async function createAppDevProject(
  payload: {
    name: string
    description: string
    dir_path: string
    create_mode: "blank"
  },
  files?: File[],
  importZip?: File,
): Promise<AppDevProject> {
  const formData = new FormData()
  formData.append("name", payload.name)
  formData.append("description", payload.description)
  formData.append("dir_path", payload.dir_path)
  formData.append("create_mode", payload.create_mode)
  if (files) {
    for (const file of files) {
      formData.append("files", file, file.webkitRelativePath || file.name)
    }
  }
  if (importZip) {
    formData.append("import_zip", importZip, importZip.name)
  }
  const resp = await apiFetchResponse(`${API}/projects`, { method: "POST", body: formData })
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "创建失败" }))
    throw new Error(body.detail ?? "创建失败")
  }
  return resp.json()
}

async function updateProject(id: number, payload: { name: string; description: string }): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("项目更新失败")
}

async function deleteProject(id: number): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`, { method: "DELETE" })
  if (!resp.ok) throw new Error("项目删除失败")
}

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const entries = Array.from(dataTransfer.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => Boolean(entry))

  if (entries.length === 0) return Array.from(dataTransfer.files)

  const nestedFiles = await Promise.all(entries.map((entry) => readDroppedEntry(entry)))
  return nestedFiles.flat()
}

async function readDroppedEntry(entry: FileSystemEntry, parentPath = ""): Promise<File[]> {
  if (entry.isFile) {
    const file = await readDroppedFile(entry as FileSystemFileEntry)
    const relativeName = parentPath ? `${parentPath}/${file.name}` : file.name
    return [new File([file], relativeName, { type: file.type, lastModified: file.lastModified })]
  }

  if (!entry.isDirectory) return []

  const directoryPath = parentPath ? `${parentPath}/${entry.name}` : entry.name
  const children = await readDroppedDirectory(entry as FileSystemDirectoryEntry)
  const nestedFiles = await Promise.all(children.map((child) => readDroppedEntry(child, directoryPath)))
  return nestedFiles.flat()
}

function readDroppedFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject)
  })
}

function projectDeleteDirLabel(dirPath: string) {
  const normalized = dirPath.replace(/\\/g, "/")
  if (normalized === "/root" || normalized.startsWith("/root/")) return normalized
  return normalized.startsWith("/") ? `/root${normalized}` : `/root/${normalized}`
}

function sessionWorkspaceDeleteDirLabel(sessionId: string) {
  return `/root/智能助手工作空间/${sessionId}`
}

function readDroppedDirectory(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader()
  const entries: FileSystemEntry[] = []

  return new Promise((resolve, reject) => {
    const readNextBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(entries)
          return
        }
        entries.push(...batch)
        readNextBatch()
      }, reject)
    }
    readNextBatch()
  })
}

function nameToFolderName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\w\u4e00-\u9fff-]/g, "")
    .slice(0, 60)
}

function formatRelativeTime(value: string | null | undefined) {
  if (!value) return ""
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return ""
  const diff = Date.now() - timestamp
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return "刚刚"
  if (diff < hour) return `${Math.max(1, Math.round(diff / minute))} 分钟前`
  if (diff < day) return `${Math.round(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.round(diff / day)} 天前`
  return `${Math.round(diff / (30 * day))} 个月前`
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getFilePath(file: File) {
  return file.webkitRelativePath || file.name
}

function validateProjectUploadFiles(files: File[]) {
  if (files.length > MAX_PROJECT_UPLOAD_FILES) {
    return `最多上传 ${MAX_PROJECT_UPLOAD_FILES} 个文件，当前已选择 ${files.length} 个文件`
  }
  const oversized = files.filter((file) => file.size > MAX_PROJECT_UPLOAD_FILE_SIZE)
  if (oversized.length > 0) {
    const visible = oversized
      .slice(0, 3)
      .map((file) => `${getFilePath(file)}（${formatFileSize(file.size)}）`)
      .join("、")
    const suffix = oversized.length > 3 ? ` 等 ${oversized.length} 个文件` : ""
    return `单文件最大 500 MB，${visible}${suffix} 已超限`
  }
  return ""
}

function buildUploadAddError(error: string) {
  return `本次新增失败：${error}。已忽略本次新增文件，可继续用当前已选择文件创建。`
}

function waitForUploadParsingPaint() {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, 50)
  })
}

function buildUploadedFileEntries(files: File[]): UploadedFileEntry[] {
  const folders = new Map<string, UploadedFileEntry>()
  const standaloneFiles: UploadedFileEntry[] = []

  files.forEach((file, index) => {
    const path = getFilePath(file)
    const parts = path.split("/").filter(Boolean)

    if (parts.length > 1) {
      const folderName = parts[0]
      const folder = folders.get(folderName) ?? {
        key: `folder:${folderName}`,
        type: "folder",
        name: `${folderName}/`,
        fileCount: 0,
        size: 0,
        indices: [],
      }
      folder.fileCount += 1
      folder.size += file.size
      folder.indices.push(index)
      folders.set(folderName, folder)
      return
    }

    standaloneFiles.push({
      key: `file:${path}:${file.size}:${index}`,
      type: "file",
      name: path,
      fileCount: 1,
      size: file.size,
      indices: [index],
    })
  })

  return [...folders.values(), ...standaloneFiles]
}

function projectSlug(project: AppDevProject) {
  if (project.gitea_repo) {
    const match = project.gitea_repo.match(/([^/:]+\/[^/.]+)(?:\.git)?$/)
    if (match) return match[1]
  }
  const folder = project.dir_path.split("/").filter(Boolean).at(-1)
  return folder ? `1y/${folder}` : `project-${project.id}`
}

function projectInitial(name: string) {
  return Array.from(name.trim())[0] ?? "项"
}

const CARD_ACCENTS = [
  "bg-blue-600 text-white",
  "bg-indigo-600 text-white",
  "bg-orange-600 text-white",
  "bg-emerald-600 text-white",
  "bg-violet-600 text-white",
  "bg-sky-600 text-white",
  "bg-slate-400 text-white",
  "bg-green-500 text-white",
]

function summarizeTasks(tasks: AppDevTask[] | undefined, project: AppDevProject) {
  const total = tasks?.length ?? 0
  const inProgress = tasks?.filter((task) => task.status === "running").length ?? 0
  const inReview = tasks?.filter((task) => task.status === "review").length ?? 0
  const done = tasks?.filter((task) => task.status === "done").length ?? 0
  const archived = tasks?.filter((task) => task.status === "archive").length ?? 0

  if (inReview > 0) {
    return {
      label: `${inReview} 个待评审`,
      className: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400",
    }
  }
  if (inProgress > 0 || project.status === "running") {
    return {
      label: "开发中",
      className: "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-400",
    }
  }
  if (done > 0 && done + archived >= total && total > 0) {
    return {
      label: "已完成",
      className: "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-400",
    }
  }
  if (archived > 0 && archived >= total && total > 0) {
    return {
      label: "已归档",
      className: "border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400",
    }
  }
  return {
    label: project.status === "pending" ? "待启动" : "已归档",
    className:
      project.status === "pending"
        ? "border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-400"
        : "border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400",
  }
}

export function AppDevPage() {
  const [, navigate] = useLocation()
  const [isNewRoute] = useRoute("/projects/new")
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<"created" | "name">("created")
  const [createOpen, setCreateOpen] = useState(isNewRoute)
  const [openMenuProjectId, setOpenMenuProjectId] = useState<number | null>(null)
  const [editingProject, setEditingProject] = useState<AppDevProject | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [deletingProject, setDeletingProject] = useState<AppDevProject | null>(null)
  const [infoProject, setInfoProject] = useState<AppDevProject | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [projectNameInput, setProjectNameInput] = useState("")
  const [projectRequirement, setProjectRequirement] = useState("")
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const [uploadError, setUploadError] = useState("")
  const [submitError, setSubmitError] = useState("")
  const [isAwaitingUploadSelection, setIsAwaitingUploadSelection] = useState(false)
  const [isParsingUpload, setIsParsingUpload] = useState(false)
  const [importZipFile, setImportZipFile] = useState<File | null>(null)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [importProjectName, setImportProjectName] = useState("")
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const isParsingUploadRef = useRef(false)

  useEffect(() => {
    if (isNewRoute) {
      setCreateOpen(true)
    }
  }, [isNewRoute])

  useEffect(() => {
    isParsingUploadRef.current = isParsingUpload
  }, [isParsingUpload])

  useEffect(() => {
    if (!isAwaitingUploadSelection) return
    const onFocus = () => {
      window.setTimeout(() => {
        if (!isParsingUploadRef.current) setIsAwaitingUploadSelection(false)
      }, 300)
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [isAwaitingUploadSelection])

  const isCheckingUpload = isAwaitingUploadSelection || isParsingUpload

  const startUploadSelection = useCallback(() => {
    flushSync(() => {
      setIsAwaitingUploadSelection(true)
      setUploadError("")
      setSubmitError("")
    })
  }, [])

  const cancelUploadSelection = useCallback(() => {
    setIsAwaitingUploadSelection(false)
  }, [])

  useEffect(() => {
    const fileInput = fileInputRef.current
    const folderInput = folderInputRef.current
    fileInput?.addEventListener("cancel", cancelUploadSelection)
    folderInput?.addEventListener("cancel", cancelUploadSelection)
    return () => {
      fileInput?.removeEventListener("cancel", cancelUploadSelection)
      folderInput?.removeEventListener("cancel", cancelUploadSelection)
    }
  }, [cancelUploadSelection])

  const addParsedFiles = useCallback((incoming: FileList | File[]) => {
    const arr = Array.from(incoming)
    if (arr.length === 0) return
    setUploadedFiles((prev) => {
      const existing = new Set(prev.map((f) => `${f.webkitRelativePath || f.name}:${f.size}`))
      const unique = arr.filter((f) => !existing.has(`${f.webkitRelativePath || f.name}:${f.size}`))
      const next = [...prev, ...unique]
      const error = validateProjectUploadFiles(next)
      if (error) {
        const message = buildUploadAddError(error)
        setUploadError(message)
        toast.error(message)
        return prev
      }
      setUploadError("")
      setSubmitError("")
      return next
    })
  }, [])

  const addFiles = useCallback(
    async (incoming: FileList | File[]) => {
      const files = Array.from(incoming)
      if (files.length === 0) {
        setIsAwaitingUploadSelection(false)
        return
      }
      setIsAwaitingUploadSelection(false)
      setIsParsingUpload(true)
      setUploadError("")
      setSubmitError("")
      try {
        await waitForUploadParsingPaint()
        addParsedFiles(files)
      } finally {
        setIsParsingUpload(false)
      }
    },
    [addParsedFiles],
  )

  const addDroppedFiles = useCallback(
    async (dataTransfer: DataTransfer) => {
      setIsParsingUpload(true)
      setUploadError("")
      setSubmitError("")
      try {
        const filesPromise = collectDroppedFiles(dataTransfer)
        await waitForUploadParsingPaint()
        const files = await filesPromise
        if (files.length > 0) addParsedFiles(files)
      } catch (error) {
        const message = error instanceof Error ? error.message : "解析文件失败"
        setUploadError(`本次新增失败：${message}。已忽略本次新增文件，可继续用当前已选择文件创建。`)
        toast.error(message)
      } finally {
        setIsParsingUpload(false)
      }
    },
    [addParsedFiles],
  )

  const projectsQuery = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchProjects,
  })

  const projects = projectsQuery.data ?? []
  const taskQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: ["agent-board", "tasks", project.id],
      queryFn: () => fetchProjectTasks(project.id),
      enabled: projects.length > 0,
    })),
  })

  const tasksByProjectId = useMemo(() => {
    const map = new Map<number, AppDevTask[]>()
    projects.forEach((project, index) => {
      map.set(project.id, taskQueries[index]?.data ?? [])
    })
    return map
  }, [projects, taskQueries])

  const deletingProjectSessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", deletingProject?.id],
    queryFn: () => fetchProjectSessions(deletingProject!.id),
    enabled: Boolean(deletingProject),
  })

  const deletingProjectDirs = useMemo(() => {
    if (!deletingProject) return []
    const dirs = [
      projectDeleteDirLabel(deletingProject.dir_path),
      ...(deletingProjectSessionsQuery.data ?? []).map((session) =>
        sessionWorkspaceDeleteDirLabel(session.session_id),
      ),
    ]
    return Array.from(new Set(dirs))
  }, [deletingProject, deletingProjectSessionsQuery.data])

  const projectName = projectNameInput.trim() || projectRequirement.trim() || "新建项目"
  const folderName = nameToFolderName(projectName) || "新建项目"
  const newProjectPath = `/root/${folderName}`

  const resetCreateForm = useCallback(() => {
    setProjectNameInput("")
    setProjectRequirement("")
    setUploadedFiles([])
    setUploadError("")
    setSubmitError("")
    setIsAwaitingUploadSelection(false)
    setIsParsingUpload(false)
    setIsDragOver(false)
    if (fileInputRef.current) fileInputRef.current.value = ""
    if (folderInputRef.current) folderInputRef.current.value = ""
  }, [])

  const closeCreateDialog = useCallback(() => {
    resetCreateForm()
    setCreateOpen(false)
    if (isNewRoute) {
      navigate("/projects")
    }
  }, [isNewRoute, navigate, resetCreateForm])

  const createMutation = useMutation({
    mutationFn: async () => {
      if (isCheckingUpload) {
        throw new Error("正在选择或检查文件，请稍候")
      }
      const uploadValidationError = validateProjectUploadFiles(uploadedFiles)
      if (uploadValidationError) {
        throw new Error(uploadValidationError)
      }
      setSubmitError("")
      return createAppDevProject(
        {
          name: projectName,
          description: projectRequirement.trim(),
          dir_path: newProjectPath,
          create_mode: "blank",
        },
        uploadedFiles.length > 0 ? uploadedFiles : undefined,
      )
    },
    onSuccess: async (project) => {
      const now = new Date().toISOString()
      if (project.initialization_session_id) {
        useSessionStore.getState().registerCreatedSession(
          {
            id: project.initialization_session_id,
            intent: project.name,
            status: "created",
            created_at: now,
            updated_at: now,
            solution_id: APP_DEV_SOLUTION_ID,
          },
          "executing",
        )
        useSessionStore.getState().setMode(project.initialization_session_id, "executing")
      }
      resetCreateForm()
      setCreateOpen(false)
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      navigate(
        project.initialization_session_id
          ? `/p/${project.id}/chat/${project.initialization_session_id}`
          : `/p/${project.id}/chat`,
      )
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "创建失败"
      setSubmitError(message)
      toast.error(message)
    },
  })

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!importZipFile) throw new Error("请选择文件")
      const name = importProjectName.trim() || "导入项目"
      const folderName = nameToFolderName(name) || "imported-project"
      return createAppDevProject(
        { name, description: "", dir_path: `/root/${folderName}`, create_mode: "blank" },
        undefined,
        importZipFile,
      )
    },
    onSuccess: async (project) => {
      const now = new Date().toISOString()
      if (project.initialization_session_id) {
        useSessionStore.getState().registerCreatedSession(
          { id: project.initialization_session_id, intent: project.name, status: "created", created_at: now, updated_at: now, solution_id: APP_DEV_SOLUTION_ID },
          "executing",
        )
        useSessionStore.getState().setMode(project.initialization_session_id, "executing")
      }
      setImportDialogOpen(false)
      setImportZipFile(null)
      setImportProjectName("")
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      navigate(project.initialization_session_id ? `/p/${project.id}/chat/${project.initialization_session_id}` : `/p/${project.id}/chat`)
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "导入失败")
    },
  })

  const updateMutation = useMutation({
    mutationFn: (payload: { id: number; name: string; description: string }) =>
      updateProject(payload.id, { name: payload.name, description: payload.description }),
    onSuccess: async () => {
      setEditingProject(null)
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      toast.success("项目已更新")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "项目更新失败")
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteProject,
    onSuccess: async () => {
      setDeletingProject(null)
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      toast.success("项目已删除")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "项目删除失败")
    },
  })

  const startRenameProject = useCallback((project: AppDevProject) => {
    setOpenMenuProjectId(null)
    setEditingProject(project)
    setEditName(project.name)
    setEditDescription(project.description)
  }, [])

  const startDeleteProject = useCallback((project: AppDevProject) => {
    setOpenMenuProjectId(null)
    setDeletingProject(project)
  }, [])


  const visibleProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const filtered = keyword
      ? projects.filter((project) => {
          const haystack = `${project.name} ${project.description} ${projectSlug(project)}`.toLowerCase()
          return haystack.includes(keyword)
        })
      : projects

    return [...filtered].sort((a, b) => {
      if (sortBy === "name") return a.name.localeCompare(b.name, "zh-CN")
      return Date.parse(b.created_at) - Date.parse(a.created_at)
    })
  }, [projects, query, sortBy])

  const runningProjects = projects.filter((project) => project.status === "running").length
  const reviewCount = projects.reduce(
    (sum, project) =>
      sum + (tasksByProjectId.get(project.id)?.filter((task) => task.status === "review").length ?? 0),
    0,
  )

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex min-h-screen max-w-[1760px] flex-col">
        <header className="flex h-14 shrink-0 items-center border-b border-border bg-card px-5">
          <img
            src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
            alt="Blade AI"
            className="h-7"
          />
          <div className="ml-3 border-l border-border pl-3">
            <div className="text-lg font-semibold leading-5 tracking-normal text-foreground">
              软件工厂
            </div>
            <VersionBadge className="mt-0.5" />
          </div>
          <div className="flex-1" />
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            onLogout={logout}
          />
        </header>

        <main className="flex-1 overflow-y-auto bg-background">
          <section className="flex flex-wrap items-end justify-between gap-4 border-b border-border px-6 py-5">
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-semibold tracking-normal text-foreground">项目</h1>
                <span className="rounded-full bg-muted px-2.5 py-0.5 text-sm font-semibold text-muted-foreground">
                  共 {projects.length} 个
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-orange-200" />
                  {runningProjects} 个智能体进行中
                </span>
                <span className="text-border">·</span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  {reviewCount} 个变更待评审
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <label className="flex h-9 w-[280px] max-w-full items-center gap-2.5 rounded-lg border border-input bg-card px-3 text-sm text-muted-foreground focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
                <Search size={15} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索项目..."
                  className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
                />
              </label>
              <Select
                value={sortBy}
                onValueChange={(value) => setSortBy(value as "created" | "name")}
              >
                <SelectTrigger className="!h-9 min-w-[100px] rounded-lg border-input bg-card px-3 text-sm text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/15 [&_svg]:ml-1.5">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="created">最新创建</SelectItem>
                  <SelectItem value="name">项目名称</SelectItem>
                </SelectContent>
              </Select>
              <label className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-4 text-sm font-medium text-secondary-foreground shadow-sm hover:bg-accent">
                <Download size={15} />
                导入项目
                <input
                  type="file"
                  accept=".zip"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) {
                      setImportZipFile(f)
                      setImportDialogOpen(true)
                    }
                    e.target.value = ""
                  }}
                />
              </label>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#5b5bd6] px-4 text-sm font-medium text-white shadow-[0_4px_12px_rgba(72,72,190,0.26)] hover:bg-[#4f4fc7]"
              >
                <Plus size={15} />
                新建项目
              </button>
            </div>
          </section>

          <section className="px-6 py-5">
            {projectsQuery.isPending ? <ProjectGridLoading /> : null}
            {projectsQuery.isError ? (
              <div className="rounded-[12px] border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                项目列表加载失败。
              </div>
            ) : null}
            {!projectsQuery.isPending && !projectsQuery.isError && visibleProjects.length === 0 ? (
              <EmptyProjects onCreate={() => setCreateOpen(true)} />
            ) : null}
            {visibleProjects.length > 0 ? (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                {visibleProjects.map((project, index) => (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    tasks={tasksByProjectId.get(project.id)}
                    accentClass={CARD_ACCENTS[index % CARD_ACCENTS.length]}
                    menuOpen={openMenuProjectId === project.id}
                    onOpen={() => navigate(`/p/${project.id}/chat`)}
                    onMenuOpenChange={(open) => setOpenMenuProjectId(open ? project.id : null)}
                    onRename={() => startRenameProject(project)}
                    onExportGit={async () => {
                      setOpenMenuProjectId(null)
                      try {
                        const resp = await apiFetchResponse(`${API}/projects/${project.id}/export-git`)
                        if (!resp.ok) throw new Error("导出失败")
                        const blob = await resp.blob()
                        const url = URL.createObjectURL(blob)
                        const a = document.createElement("a")
                        a.href = url
                        a.download = `${project.name}.zip`
                        document.body.appendChild(a)
                        a.click()
                        document.body.removeChild(a)
                        URL.revokeObjectURL(url)
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : "导出失败")
                      }
                    }}
                    onInfo={() => {
                      setOpenMenuProjectId(null)
                      setInfoProject(project)
                    }}
                    onDelete={() => startDeleteProject(project)}
                  />
                ))}
              </div>
            ) : null}
          </section>
        </main>
      </div>

      {createOpen ? (
        <CreateProjectDialog
          projectNameInput={projectNameInput}
          projectRequirement={projectRequirement}
          uploadedFiles={uploadedFiles}
          uploadError={uploadError}
          submitError={submitError}
          isDragOver={isDragOver}
          isAwaitingUploadSelection={isAwaitingUploadSelection}
          isParsingUpload={isParsingUpload}
          isPending={createMutation.isPending}
          fileInputRef={fileInputRef}
          folderInputRef={folderInputRef}
          onProjectNameChange={setProjectNameInput}
          onProjectRequirementChange={setProjectRequirement}
          onStartFileSelection={startUploadSelection}
          onAddFiles={addFiles}
          onAddDroppedFiles={addDroppedFiles}
          onRemoveFile={(index) =>
            setUploadedFiles((prev) => {
              const next = prev.filter((_, i) => i !== index)
              const nextError = validateProjectUploadFiles(next)
              setUploadError(nextError ? buildUploadAddError(nextError) : "")
              if (!nextError) setSubmitError("")
              return next
            })
          }
          onDragOverChange={setIsDragOver}
          onClose={closeCreateDialog}
          onSubmit={() => {
            if (isCheckingUpload) {
              setSubmitError("正在选择或检查文件，请稍候")
              return
            }
            const uploadValidationError = validateProjectUploadFiles(uploadedFiles)
            if (uploadValidationError) {
              setUploadError(buildUploadAddError(uploadValidationError))
              setSubmitError(uploadValidationError)
              toast.error(uploadValidationError)
              return
            }
            setSubmitError("")
            createMutation.mutate()
          }}
          onImportClick={() => {
            closeCreateDialog()
            setImportOpen(true)
          }}
        />
      ) : null}

      {editingProject ? (
        <EditProjectDialog
          projectName={editName}
          projectDescription={editDescription}
          isPending={updateMutation.isPending}
          onNameChange={setEditName}
          onDescriptionChange={setEditDescription}
          onClose={() => setEditingProject(null)}
          onSubmit={() =>
            updateMutation.mutate({
              id: editingProject.id,
              name: editName.trim(),
              description: editDescription.trim(),
            })
          }
        />
      ) : null}

      {deletingProject ? (
        <DeleteProjectDialog
          project={deletingProject}
          deleteDirs={deletingProjectDirs}
          isLoadingDirs={deletingProjectSessionsQuery.isFetching}
          isPending={deleteMutation.isPending}
          onClose={() => setDeletingProject(null)}
          onConfirm={() => deleteMutation.mutate(deletingProject.id)}
        />
      ) : null}

      {infoProject ? (
        <ProjectInfoDialog project={infoProject} onClose={() => setInfoProject(null)} />
      ) : null}

      {importDialogOpen && importZipFile ? (
        <ImportProjectZipDialog
          fileName={importZipFile.name}
          projectName={importProjectName}
          isPending={importMutation.isPending}
          onNameChange={setImportProjectName}
          onClose={() => { setImportDialogOpen(false); setImportZipFile(null); setImportProjectName("") }}
          onSubmit={() => importMutation.mutate()}
        />
      ) : null}

      {importOpen ? (
        <ImportProjectDialog
          onClose={() => setImportOpen(false)}
          onImported={async (projectId) => {
            setImportOpen(false)
            await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
            navigate(`/p/${projectId}/chat`)
          }}
        />
      ) : null}
    </div>
  )
}

function ProjectCard({
  project,
  tasks,
  accentClass,
  menuOpen,
  onOpen,
  onMenuOpenChange,
  onRename,
  onExportGit,
  onInfo,
  onDelete,
}: {
  project: AppDevProject
  tasks: AppDevTask[] | undefined
  accentClass: string
  menuOpen: boolean
  onOpen: () => void
  onMenuOpenChange: (open: boolean) => void
  onRename: () => void
  onExportGit: () => void
  onInfo: () => void
  onDelete: () => void
}) {
  const summary = summarizeTasks(tasks, project)
  const taskCount = tasks?.length ?? 0
  const openTasks = tasks?.filter((task) => !["done", "archive"].includes(task.status)).length ?? 0
  const badgeLabel = summary.label.includes("待评审") ? summary.label : openTasks > 0 ? `${openTasks} 个进行中` : summary.label
  return (
    <article
      className="group relative flex min-h-[180px] flex-col rounded-xl border border-border bg-card p-5 text-left shadow-sm outline-none transition hover:-translate-y-0.5 hover:shadow-md focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15"
    >
      <button type="button" aria-label={`打开${project.name}`} onClick={onOpen} className="absolute inset-0 z-0 rounded-xl" />
      <div className="pointer-events-none relative z-10 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg text-sm font-semibold ${accentClass}`}>
            {projectInitial(project.name)}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{project.name}</h2>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{projectSlug(project)}</p>
          </div>
        </div>
        <div className="pointer-events-auto relative shrink-0">
          <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`${project.name} 项目操作`}
                onClick={(event) => event.stopPropagation()}
                className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground opacity-70 transition hover:bg-accent hover:text-accent-foreground hover:opacity-100 focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 group-hover:opacity-100 data-[state=open]:bg-accent data-[state=open]:opacity-100"
              >
                <MoreHorizontal size={16} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="min-w-36">
              <DropdownMenuItem onSelect={onRename}>
                <Pencil size={14} />
                重命名
              </DropdownMenuItem>
              {project.gitea_repo ? (
                <DropdownMenuItem onSelect={onExportGit}>
                  <Download size={14} />
                  导出项目
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={onInfo}>
                <Info size={14} />
                信息
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 size={14} />
                删除项目
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <p className="pointer-events-none relative z-10 mt-4 line-clamp-2 min-h-[2.5rem] text-sm leading-relaxed text-muted-foreground">
        {project.description || "暂无项目描述。"}
      </p>

      <div className="pointer-events-none relative z-10 mt-auto border-t border-border pt-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className={`rounded-md border px-2 py-0.5 text-xs font-medium ${summary.className}`}>
              {badgeLabel}
            </span>
            <span className="text-xs text-muted-foreground">{taskCount} 个任务</span>
          </div>
          <span className="text-xs text-muted-foreground">{formatRelativeTime(project.created_at)}</span>
        </div>
      </div>
    </article>
  )
}

function CreateProjectDialog({
  projectNameInput,
  projectRequirement,
  uploadedFiles,
  uploadError,
  submitError,
  isDragOver,
  isAwaitingUploadSelection,
  isParsingUpload,
  isPending,
  fileInputRef,
  folderInputRef,
  onProjectNameChange,
  onProjectRequirementChange,
  onStartFileSelection,
  onAddFiles,
  onAddDroppedFiles,
  onRemoveFile,
  onDragOverChange,
  onClose,
  onSubmit,
  onImportClick,
}: {
  projectNameInput: string
  projectRequirement: string
  uploadedFiles: File[]
  uploadError: string
  submitError: string
  isDragOver: boolean
  isAwaitingUploadSelection: boolean
  isParsingUpload: boolean
  isPending: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  folderInputRef: React.RefObject<HTMLInputElement | null>
  onProjectNameChange: (value: string) => void
  onProjectRequirementChange: (value: string) => void
  onStartFileSelection: () => void
  onAddFiles: (files: FileList | File[]) => void | Promise<void>
  onAddDroppedFiles: (dataTransfer: DataTransfer) => void | Promise<void>
  onRemoveFile: (index: number) => void
  onDragOverChange: (value: boolean) => void
  onClose: () => void
  onSubmit: () => void
  onImportClick: () => void
}) {
  const isCheckingUpload = isAwaitingUploadSelection || isParsingUpload
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!isPending && !isCheckingUpload) onSubmit()
  }
  const uploadedEntries = useMemo(() => buildUploadedFileEntries(uploadedFiles), [uploadedFiles])
  const removeUploadedEntry = (entry: UploadedFileEntry) => {
    for (const index of [...entry.indices].sort((a, b) => b - a)) {
      onRemoveFile(index)
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-3 sm:items-center">
      <button type="button" aria-label="关闭新建项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={handleSubmit}
        className="relative my-3 flex max-h-[calc(100vh-1.5rem)] w-full max-w-[760px] flex-col overflow-hidden rounded-xl bg-card shadow-xl"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 z-10 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={16} />
        </button>
        <div className="min-h-0 overflow-y-auto px-7 pb-5 pt-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-normal text-foreground">新建项目</h2>
            <p className="mt-2 text-[15px] leading-6 text-muted-foreground">填写信息，智能体会据此在 Gitea 建立仓库与初始化卡片。</p>
          </div>

          <div className="mt-5 grid gap-4">
            <label className="grid gap-2">
              <span className="text-sm font-medium text-foreground">项目名称</span>
              <input
                value={projectNameInput}
                onChange={(event) => onProjectNameChange(event.target.value)}
                placeholder=""
                className="min-h-11 rounded-lg border border-input bg-transparent px-3.5 text-base text-foreground outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
              />
            </label>

            <label className="grid gap-2">
              <span className="text-sm font-medium text-foreground">项目描述</span>
              <textarea
                value={projectRequirement}
                onChange={(event) => onProjectRequirementChange(event.target.value)}
                placeholder=""
                className="min-h-24 resize-none rounded-lg border border-input bg-transparent px-3.5 py-2.5 text-base leading-6 text-foreground outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
              />
            </label>

            <div>
              <div className="mb-2 flex items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">项目文件</span>
                <span className="text-sm text-muted-foreground">· 选填</span>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                if (event.target.files) void onAddFiles(event.target.files)
                event.target.value = ""
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              // @ts-expect-error -- webkitdirectory is non-standard but supported by Chromium.
              webkitdirectory=""
              className="hidden"
              onChange={(event) => {
                if (event.target.files) void onAddFiles(event.target.files)
                event.target.value = ""
              }}
            />
            <div
              onDragOver={(event) => {
                event.preventDefault()
                onDragOverChange(true)
              }}
              onDragLeave={() => onDragOverChange(false)}
              onDrop={(event) => {
                event.preventDefault()
                onDragOverChange(false)
                void onAddDroppedFiles(event.dataTransfer)
              }}
              className={`flex min-h-[150px] w-full flex-col items-center justify-center rounded-lg border border-dashed px-5 py-5 text-center transition-colors ${
                isDragOver ? "border-primary bg-primary/5" : "border-border bg-muted/30 hover:border-primary"
              }`}
            >
              <span className="grid h-10 w-10 place-items-center rounded-lg border border-border bg-card text-primary shadow-sm">
                {isParsingUpload ? <Loader2 size={21} className="animate-spin" /> : <Upload size={21} />}
              </span>
              <span className="mt-4 text-base font-semibold text-foreground">
                {isParsingUpload ? "正在解析并检查文件..." : "把文件或整个项目文件夹拖到这里"}
              </span>
              <span className="mt-1 text-sm text-muted-foreground">
                {isParsingUpload ? "正在检查文件数量和单文件大小，完成前暂不能创建项目" : "拖放支持文件与文件夹，也可以从下方选择"}
              </span>
              <div className="mt-4 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  disabled={isCheckingUpload || isPending}
                  onClick={() => {
                    onStartFileSelection()
                    fileInputRef.current?.click()
                  }}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-4 text-sm font-semibold text-secondary-foreground shadow-sm hover:bg-accent"
                >
                  <FileText size={15} />
                  选择文件
                </button>
                <button
                  type="button"
                  disabled={isCheckingUpload || isPending}
                  onClick={() => {
                    onStartFileSelection()
                    folderInputRef.current?.click()
                  }}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-4 text-sm font-semibold text-secondary-foreground shadow-sm hover:bg-accent"
                >
                  <FolderOpen size={15} />
                  选择文件夹
                </button>
              </div>
            </div>

            <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <Info size={14} />
              <span>文件夹按目录结构整体上传，自动忽略 .git / node_modules · 最多 1000 个文件 · 单文件 ≤ 500 MB</span>
            </div>

            {uploadError ? (
              <div className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                {uploadError}
              </div>
            ) : null}

            {uploadedEntries.length > 0 ? (
              <div className="mt-3 grid max-h-40 gap-2 overflow-y-auto">
                <div className="rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                  已选择 {uploadedFiles.length} 个文件 · 合计{" "}
                  {formatFileSize(uploadedFiles.reduce((sum, file) => sum + file.size, 0))}
                </div>
                {uploadedEntries.map((entry) => (
                  <div
                    key={entry.key}
                    className="flex min-h-[58px] items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ${
                          entry.type === "folder" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {entry.type === "folder" ? <FolderOpen size={17} /> : <FileText size={17} />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">{entry.name}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {entry.type === "folder" ? `保留目录结构 · ${entry.fileCount} 个文件` : "单文件"} ·{" "}
                          {formatFileSize(entry.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeUploadedEntry(entry)}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      aria-label="移除文件"
                    >
                      <X size={15} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-border bg-card px-7 py-4">
          <button
            type="button"
            onClick={onImportClick}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground/60 hover:text-muted-foreground"
          >
            <Upload size={11} />
            通过完整session创建
          </button>
          <div className="flex gap-3">
            <div className="flex min-w-[220px] flex-col items-end justify-center text-right">
              {isAwaitingUploadSelection ? (
                <span className="text-xs text-muted-foreground">等待文件选择确认，完成前暂不能创建</span>
              ) : isParsingUpload ? (
                <span className="text-xs text-muted-foreground">正在解析并检查文件，请稍候</span>
              ) : isPending ? (
                <span className="text-xs text-muted-foreground">正在上传项目文件并初始化智能体，请勿关闭页面</span>
              ) : submitError ? (
                <span className="text-xs font-medium text-red-600 dark:text-red-300">{submitError}，请调整后重试</span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="h-10 rounded-lg border border-border px-5 text-sm font-medium text-muted-foreground hover:bg-accent"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={isPending || isCheckingUpload}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#5b5bd6] px-6 text-sm font-semibold text-white shadow-[0_4px_12px_rgba(72,72,190,0.26)] hover:bg-[#4f4fc7] disabled:opacity-60"
            >
              {isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
              {isPending ? "正在创建项目..." : submitError ? "重试创建" : "交给智能体创建"}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}

function EditProjectDialog({
  projectName,
  projectDescription,
  isPending,
  onNameChange,
  onDescriptionChange,
  onClose,
  onSubmit,
}: {
  projectName: string
  projectDescription: string
  isPending: boolean
  onNameChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onClose: () => void
  onSubmit: () => void
}) {
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!projectName.trim() || isPending) return
    onSubmit()
  }

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <button type="button" aria-label="关闭重命名项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={handleSubmit}
        className="relative w-full max-w-[560px] rounded-2xl bg-card p-8 shadow-xl"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-foreground">重命名项目</h2>

        <div className="mt-7 grid gap-5">
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-foreground">项目名称</span>
            <input
              value={projectName}
              onChange={(event) => onNameChange(event.target.value)}
              className="min-h-12 rounded-lg border border-input bg-transparent px-4 text-base text-foreground outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
            />
          </label>
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-foreground">项目描述</span>
            <textarea
              value={projectDescription}
              onChange={(event) => onDescriptionChange(event.target.value)}
              className="min-h-28 resize-none rounded-lg border border-input bg-transparent px-4 py-3 text-base leading-7 text-foreground outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
            />
          </label>
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-lg border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!projectName.trim() || isPending}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[#5b5bd6] px-6 text-base font-semibold text-white shadow-[0_4px_12px_rgba(72,72,190,0.22)] hover:bg-[#4f4fc7] disabled:opacity-60"
          >
            {isPending ? <Loader2 size={17} className="animate-spin" /> : <Pencil size={17} />}
            保存
          </button>
        </div>
      </form>
    </div>
  )
}

function DeleteProjectDialog({
  project,
  deleteDirs,
  isLoadingDirs,
  isPending,
  onClose,
  onConfirm,
}: {
  project: AppDevProject
  deleteDirs: string[]
  isLoadingDirs: boolean
  isPending: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <button type="button" aria-label="关闭删除项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <div className="relative w-full max-w-[500px] rounded-2xl bg-card p-8 shadow-xl">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-foreground">删除项目</h2>
        <p className="mt-4 text-base leading-7 text-muted-foreground">
          删除后会移除「{project.name}」及其云电脑上的文件目录，此操作不可撤销。
        </p>
        <div className="mt-5 rounded-xl border border-red-200 bg-red-50/70 p-4 dark:border-red-900/70 dark:bg-red-950/25">
          <div className="text-sm font-semibold text-red-950 dark:text-red-100">将删除以下文件夹</div>
          {isLoadingDirs ? (
            <div className="mt-3 flex items-center gap-2 text-sm text-red-900/70 dark:text-red-100/70">
              <Loader2 size={15} className="animate-spin" />
              正在读取关联会话...
            </div>
          ) : (
            <ul className="mt-3 max-h-36 space-y-2 overflow-auto text-sm text-red-950 dark:text-red-100">
              {deleteDirs.map((dir) => (
                <li
                  key={dir}
                  className="rounded-md border border-red-200/80 bg-white/75 px-3 py-2 font-mono text-[13px] leading-5 dark:border-red-900/70 dark:bg-red-950/30"
                >
                  {dir}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-lg border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={onConfirm}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-red-600 px-6 text-base font-semibold text-white shadow-[0_4px_12px_rgba(220,38,38,0.22)] hover:bg-red-700 disabled:opacity-60"
          >
            {isPending ? <Loader2 size={17} className="animate-spin" /> : <Trash2 size={17} />}
            删除项目
          </button>
        </div>
      </div>
    </div>
  )
}

function EmptyProjects({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex min-h-[360px] flex-col items-center justify-center rounded-[16px] border border-dashed border-border bg-muted/30 text-center">
      <CheckCircle2 size={36} className="text-muted-foreground" />
      <h2 className="mt-4 text-xl font-semibold text-foreground">暂无项目</h2>
      <button
        type="button"
        onClick={onCreate}
        className="mt-5 inline-flex h-11 items-center gap-2 rounded-[11px] bg-[#5b5bd6] px-5 text-base font-semibold text-white hover:bg-[#4f4fc7]"
      >
        <Plus size={18} />
        新建项目
      </button>
    </div>
  )
}

function ProjectGridLoading() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="min-h-[180px] rounded-xl border border-border bg-card p-5">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-muted" />
            <div className="space-y-2">
              <div className="h-4 w-28 rounded bg-muted" />
              <div className="h-3 w-36 rounded bg-muted/70" />
            </div>
          </div>
          <div className="mt-5 space-y-2">
            <div className="h-3.5 rounded bg-muted/70" />
            <div className="h-3.5 w-2/3 rounded bg-muted/70" />
          </div>
          <div className="mt-6 flex items-center justify-between border-t border-border pt-3">
            <CalendarClock size={14} className="text-muted-foreground/40" />
            <div className="h-3 w-16 rounded bg-muted/70" />
          </div>
        </div>
      ))}
    </div>
  )
}

// ── Project Info Dialog ──────────────────────────────────────────────────

function getGiteaBrowserUrl(giteaRepo: string, giteaBaseUrl: string): string | null {
  if (!giteaRepo || !giteaBaseUrl) return null
  const base = giteaBaseUrl.replace(/\/+$/, "")
  try {
    const repoUrl = new URL(giteaRepo)
    return `${base}${repoUrl.pathname.replace(/\.git$/, "")}`
  } catch {
    // gitea_repo 不是完整 URL，当作相对路径处理
    const path = giteaRepo.replace(/\.git$/, "").replace(/^\/+/, "")
    return path ? `${base}/${path}` : null
  }
}

function ProjectInfoDialog({ project, onClose }: { project: AppDevProject; onClose: () => void }) {
  const [exporting, setExporting] = useState(false)
  const [showConversations, setShowConversations] = useState(false)
  const [showBoardSessions, setShowBoardSessions] = useState(false)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", project.id],
    queryFn: () => fetchProjectSessions(project.id),
  })

  const envBucketsQuery = useQuery({
    queryKey: ["user-env-buckets"],
    queryFn: envBucketsApi.listEnvBuckets,
  })
  const platformEnvQuery = useQuery({
    queryKey: ["platform-env-readonly"],
    queryFn: envBucketsApi.getPlatformEnvReadonly,
  })

  const sessions = sessionsQuery.data ?? []
  const boardSessions = sessions.filter((s) => s.session_type === "agent_board_task")
  const otherSessions = sessions.filter((s) => s.session_type !== "agent_board_task")

  const giteaBaseUrl =
    envBucketsQuery.data?.find((b) => b.bucket === "global")?.env?.GITEA_URL
    || platformEnvQuery.data?.env?.GITEA_URL
    || ""
  const giteaBrowserUrl = getGiteaBrowserUrl(project.gitea_repo, giteaBaseUrl)

  const openSession = (sessionId: string) => {
    window.open(`/p/${project.id}/chat/${sessionId}`, "_blank")
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
        <button type="button" aria-label="关闭" className="absolute inset-0 cursor-default" onClick={onClose} />
        <div className="relative max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-card p-6 shadow-xl">
          <button
            type="button"
            onClick={onClose}
            className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            aria-label="关闭"
          >
            <X size={16} />
          </button>

          <h2 className="text-lg font-semibold text-foreground">{project.name}</h2>
          {project.description ? (
            <p className="mt-1 text-sm text-muted-foreground">{project.description}</p>
          ) : null}

          <div className="mt-5 space-y-3 text-sm">
            <InfoRow label="工作目录" value={project.dir_path} />
            <InfoRow label="状态" value={project.status === "running" ? "运行中" : project.status === "pending" ? "待启动" : "已停止"} />
            <InfoRow label="创建时间" value={new Date(project.created_at).toLocaleString("zh-CN")} />
            <InfoRow label="更新时间" value={new Date(project.updated_at).toLocaleString("zh-CN")} />

            {giteaBrowserUrl ? (
              <div className="flex items-start gap-3">
                <span className="w-20 shrink-0 text-muted-foreground">Git 仓库</span>
                <a
                  href={giteaBrowserUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline"
                >
                  {projectSlug(project)}
                  <ArrowUpRight size={12} />
                </a>
              </div>
            ) : (
              <InfoRow label="Git 仓库" value={projectSlug(project)} />
            )}
          </div>

          {/* 会话列表 */}
          {sessionsQuery.isLoading ? (
            <div className="mt-5 flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 size={12} className="animate-spin" />
              加载会话...
            </div>
          ) : sessions.length > 0 ? (
            <div className="mt-5 space-y-2">
              {otherSessions.length > 0 ? (
                <CollapsibleSessionGroup
                  title={`对话会话 (${otherSessions.length})`}
                  open={showConversations}
                  onToggle={() => setShowConversations((v) => !v)}
                >
                  {otherSessions.map((s) => (
                    <SessionLink
                      key={s.id}
                      label={s.label || s.session_id.slice(0, 8)}
                      time={s.created_at}
                      onClick={() => openSession(s.session_id)}
                    />
                  ))}
                </CollapsibleSessionGroup>
              ) : null}
              {boardSessions.length > 0 ? (
                <CollapsibleSessionGroup
                  title={`看板会话 (${boardSessions.length})`}
                  open={showBoardSessions}
                  onToggle={() => setShowBoardSessions((v) => !v)}
                >
                  {boardSessions.map((s) => (
                    <SessionLink
                      key={s.id}
                      label={s.label || s.session_id.slice(0, 8)}
                      time={s.created_at}
                      onClick={() => openSession(s.session_id)}
                    />
                  ))}
                </CollapsibleSessionGroup>
              ) : null}
            </div>
          ) : null}

          {/* 导出完整 Session */}
          <div className="mt-5 flex justify-end border-t border-border pt-3">
            <button
              type="button"
              onClick={() => setExporting(true)}
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground/60 transition hover:text-muted-foreground"
            >
              <Download size={11} />
              导出完整 Session
            </button>
          </div>
        </div>
      </div>

      {exporting ? (
        <ExportProjectDialog project={project} onClose={() => setExporting(false)} />
      ) : null}
    </>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-all text-foreground">{value}</span>
    </div>
  )
}

function CollapsibleSessionGroup({
  title,
  open,
  onToggle,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className="rounded-lg border border-border">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground transition hover:text-foreground"
      >
        <ChevronRight size={13} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        {title}
      </button>
      {open ? <div className="border-t border-border px-1 py-1">{children}</div> : null}
    </div>
  )
}

function SessionLink({ label, time, onClick }: { label: string; time: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition hover:bg-accent"
    >
      <MessageSquare size={13} className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-foreground">{label}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{new Date(time).toLocaleDateString("zh-CN")}</span>
      <ArrowUpRight size={12} className="shrink-0 text-muted-foreground/50" />
    </button>
  )
}

// ── Import Project Zip Dialog ────────────────────────────────────────────

function ImportProjectZipDialog({
  fileName,
  projectName,
  isPending,
  onNameChange,
  onClose,
  onSubmit,
}: {
  fileName: string
  projectName: string
  isPending: boolean
  onNameChange: (v: string) => void
  onClose: () => void
  onSubmit: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <button type="button" aria-label="关闭" className="absolute inset-0 cursor-default" onClick={isPending ? undefined : onClose} />
      <div className="relative w-full max-w-md rounded-2xl bg-card p-6 shadow-xl">
        <button
          type="button"
          onClick={onClose}
          disabled={isPending}
          className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          aria-label="关闭"
        >
          <X size={16} />
        </button>

        <h2 className="text-lg font-semibold text-foreground">导入项目</h2>
        <p className="mt-1 text-sm text-muted-foreground">{fileName}</p>

        <div className="mt-5">
          <label className="text-sm font-medium text-foreground">
            项目名称
            <input
              type="text"
              value={projectName}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="输入项目名称"
              disabled={isPending}
              className="mt-1.5 block w-full rounded-lg border border-input bg-transparent px-3 py-2 text-sm font-normal text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/15 disabled:opacity-50"
              onKeyDown={(e) => { if (e.key === "Enter" && !isPending) onSubmit() }}
            />
          </label>
        </div>

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="h-9 rounded-lg border border-border px-4 text-sm font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending || !projectName.trim()}
            onClick={onSubmit}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#5b5bd6] px-5 text-sm font-semibold text-white shadow-[0_4px_12px_rgba(72,72,190,0.26)] hover:bg-[#4f4fc7] disabled:opacity-60"
          >
            {isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
            创建
          </button>
        </div>
      </div>
    </div>
  )
}
