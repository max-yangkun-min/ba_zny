import { useAuthStore, useSessionStore } from "@blade-hq/agent-kit/react"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { HeaderActions } from "@/components/layout/HeaderActions"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  CalendarClock,
  CheckCircle2,
  Download,
  FileText,
  FolderOpen,
  Info,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { ExportProjectDialog, ImportProjectDialog } from "./ProjectImportExport"
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation, useRoute } from "wouter"

const APP_DEV_SOLUTION_ID = "app-dev"
const API = "/api/agent-board"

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

interface UploadedFileEntry {
  key: string
  type: "folder" | "file"
  name: string
  fileCount: number
  size: number
  indices: number[]
}

async function fetchProjects(): Promise<AppDevProject[]> {
  const resp = await fetch(`${API}/projects`)
  if (!resp.ok) throw new Error("项目列表加载失败")
  return resp.json()
}

async function fetchProjectTasks(projectId: number): Promise<AppDevTask[]> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`)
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
  const resp = await fetch(`${API}/projects`, { method: "POST", body: formData })
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "创建失败" }))
    throw new Error(body.detail ?? "创建失败")
  }
  return resp.json()
}

async function updateProject(id: number, payload: { name: string; description: string }): Promise<void> {
  const resp = await fetch(`${API}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("项目更新失败")
}

async function deleteProject(id: number): Promise<void> {
  const resp = await fetch(`${API}/projects/${id}`, { method: "DELETE" })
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
      className: "border-emerald-200 bg-emerald-50 text-emerald-700",
    }
  }
  if (inProgress > 0 || project.status === "running") {
    return {
      label: "开发中",
      className: "border-orange-200 bg-orange-50 text-orange-700",
    }
  }
  if (done > 0 && done + archived >= total && total > 0) {
    return {
      label: "已完成",
      className: "border-blue-200 bg-blue-50 text-blue-700",
    }
  }
  if (archived > 0 && archived >= total && total > 0) {
    return {
      label: "已归档",
      className: "border-slate-200 bg-slate-50 text-slate-500",
    }
  }
  return {
    label: project.status === "pending" ? "待启动" : "已归档",
    className:
      project.status === "pending"
        ? "border-violet-200 bg-violet-50 text-violet-700"
        : "border-slate-200 bg-slate-50 text-slate-500",
  }
}

export function AppDevPage() {
  const [, navigate] = useLocation()
  const [isNewRoute] = useRoute("/projects/new")
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<"created" | "name">("created")
  const [createOpen, setCreateOpen] = useState(isNewRoute)
  const [openMenuProjectId, setOpenMenuProjectId] = useState<number | null>(null)
  const [editingProject, setEditingProject] = useState<AppDevProject | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [deletingProject, setDeletingProject] = useState<AppDevProject | null>(null)
  const [exportingProject, setExportingProject] = useState<AppDevProject | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [projectNameInput, setProjectNameInput] = useState("")
  const [projectRequirement, setProjectRequirement] = useState("")
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isNewRoute) {
      setCreateOpen(true)
    }
  }, [isNewRoute])

  const addFiles = useCallback((incoming: FileList | File[]) => {
    const arr = Array.from(incoming)
    if (arr.length === 0) return
    setUploadedFiles((prev) => {
      const existing = new Set(prev.map((f) => `${f.webkitRelativePath || f.name}:${f.size}`))
      const unique = arr.filter((f) => !existing.has(`${f.webkitRelativePath || f.name}:${f.size}`))
      return [...prev, ...unique]
    })
  }, [])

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

  const projectName = projectNameInput.trim() || projectRequirement.trim() || "新建项目"
  const folderName = nameToFolderName(projectName) || "新建项目"
  const newProjectPath = `/root/${folderName}`

  const resetCreateForm = useCallback(() => {
    setProjectNameInput("")
    setProjectRequirement("")
    setUploadedFiles([])
    setIsDragOver(false)
  }, [])

  const closeCreateDialog = useCallback(() => {
    setCreateOpen(false)
    if (isNewRoute) {
      navigate("/projects")
    }
  }, [isNewRoute, navigate])

  const createMutation = useMutation({
    mutationFn: async () =>
      createAppDevProject(
        {
          name: projectName,
          description: projectRequirement.trim(),
          dir_path: newProjectPath,
          create_mode: "blank",
        },
        uploadedFiles.length > 0 ? uploadedFiles : undefined,
      ),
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
      toast.error(error instanceof Error ? error.message : "创建失败")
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

  const startExportProject = useCallback((project: AppDevProject) => {
    setOpenMenuProjectId(null)
    setExportingProject(project)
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
    <div className="min-h-screen bg-[#f4f4f5] p-4 text-[#24262d] sm:p-6">
      <div className="mx-auto flex min-h-[calc(100vh-3rem)] max-w-[1760px] flex-col overflow-hidden rounded-[18px] border border-[#dedfe3] bg-[#fafafa] shadow-sm">
        <header className="flex h-[72px] shrink-0 items-center border-b border-[#e5e5e8] bg-white px-7">
          <div className="grid h-9 w-9 place-items-center rounded-[9px] bg-blue-600 text-sm font-bold text-white">
            B
          </div>
          <span className="ml-3 text-lg font-semibold tracking-normal">Blade Agent</span>
          <div className="mx-5 h-5 w-px bg-[#e0e1e5]" />
          <span className="text-base font-medium text-[#30323a]">工作区</span>
          <div className="flex-1" />
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            onLogout={logout}
          />
        </header>

        <main className="flex-1 overflow-y-auto bg-white">
          <section className="flex flex-wrap items-end justify-between gap-5 border-b border-[#ececf0] px-8 py-8">
            <div>
              <div className="flex items-center gap-3">
                <h1 className="text-3xl font-semibold tracking-normal">项目</h1>
                <span className="rounded-full bg-[#eceef3] px-3 py-1 text-lg font-semibold text-[#666c78]">
                  {projects.length}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3 text-base text-[#858996]">
                <span className="inline-flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-orange-200" />
                  {runningProjects} 个智能体进行中
                </span>
                <span className="text-[#c7c9cf]">·</span>
                <span className="inline-flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  {reviewCount} 个变更待评审
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="flex h-12 w-[340px] max-w-full items-center gap-3 rounded-[12px] border border-[#e1e2e7] bg-[#fbfbfc] px-4 text-base text-[#a2a6b1] focus-within:border-[#b9b9ff] focus-within:ring-2 focus-within:ring-[#5b5bd6]/15">
                <Search size={18} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索项目..."
                  className="min-w-0 flex-1 bg-transparent text-[#30323a] outline-none placeholder:text-[#a2a6b1]"
                />
              </label>
              <Select
                value={sortBy}
                onValueChange={(value) => setSortBy(value as "created" | "name")}
              >
                <SelectTrigger className="min-w-[118px] rounded-[12px] border-[#e1e2e7] bg-white px-4 text-base text-[#5f6470] focus-visible:border-[#b9b9ff] focus-visible:ring-[#5b5bd6]/15 data-[size=default]:h-12 [&_svg]:ml-2">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end" className="border-[#e1e2e7] bg-white text-[#4f5563]">
                  <SelectItem value="created">最新创建</SelectItem>
                  <SelectItem value="name">项目名称</SelectItem>
                </SelectContent>
              </Select>
              <button
                type="button"
                onClick={() => setImportOpen(true)}
                className="inline-flex h-12 items-center gap-2 rounded-[12px] border border-[#d1d4dc] bg-white px-5 text-base font-semibold text-[#4f5563] shadow-sm hover:bg-[#f5f6f8]"
              >
                <Upload size={18} />
                导入项目
              </button>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="inline-flex h-12 items-center gap-2 rounded-[12px] bg-[#5b5bd6] px-6 text-base font-semibold text-white shadow-[0_8px_18px_rgba(72,72,190,0.26)] hover:bg-[#4f4fc7]"
              >
                <Plus size={19} />
                新建项目
              </button>
            </div>
          </section>

          <section className="px-8 py-8">
            {projectsQuery.isPending ? <ProjectGridLoading /> : null}
            {projectsQuery.isError ? (
              <div className="rounded-[12px] border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                项目列表加载失败。
              </div>
            ) : null}
            {!projectsQuery.isPending && !projectsQuery.isError && visibleProjects.length === 0 ? (
              <EmptyProjects onCreate={() => setCreateOpen(true)} />
            ) : null}
            {visibleProjects.length > 0 ? (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 2xl:grid-cols-3">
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
                    onExport={() => startExportProject(project)}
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
          isDragOver={isDragOver}
          isPending={createMutation.isPending}
          fileInputRef={fileInputRef}
          folderInputRef={folderInputRef}
          onProjectNameChange={setProjectNameInput}
          onProjectRequirementChange={setProjectRequirement}
          onAddFiles={addFiles}
          onRemoveFile={(index) => setUploadedFiles((prev) => prev.filter((_, i) => i !== index))}
          onDragOverChange={setIsDragOver}
          onClose={closeCreateDialog}
          onSubmit={() => createMutation.mutate()}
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
          isPending={deleteMutation.isPending}
          onClose={() => setDeletingProject(null)}
          onConfirm={() => deleteMutation.mutate(deletingProject.id)}
        />
      ) : null}

      {exportingProject ? (
        <ExportProjectDialog project={exportingProject} onClose={() => setExportingProject(null)} />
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
  onExport,
  onDelete,
}: {
  project: AppDevProject
  tasks: AppDevTask[] | undefined
  accentClass: string
  menuOpen: boolean
  onOpen: () => void
  onMenuOpenChange: (open: boolean) => void
  onRename: () => void
  onExport: () => void
  onDelete: () => void
}) {
  const summary = summarizeTasks(tasks, project)
  const taskCount = tasks?.length ?? 0
  const openTasks = tasks?.filter((task) => !["done", "archive"].includes(task.status)).length ?? 0
  const badgeLabel = summary.label.includes("待评审") ? summary.label : openTasks > 0 ? `${openTasks} 个进行中` : summary.label
  return (
    <article
      className="group relative flex min-h-[240px] flex-col rounded-[16px] border border-[#e4e5ea] bg-white p-7 text-left shadow-[0_3px_10px_rgba(15,23,42,0.05)] outline-none transition hover:-translate-y-0.5 hover:border-[#d4d5dd] hover:shadow-[0_12px_28px_rgba(15,23,42,0.10)] focus-within:border-[#aaaaf2] focus-within:ring-4 focus-within:ring-[#5b5bd6]/15"
    >
      <button type="button" aria-label={`打开${project.name}`} onClick={onOpen} className="absolute inset-0 z-0 rounded-[16px]" />
      <div className="pointer-events-none relative z-10 flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-4">
          <span className={`grid h-12 w-12 shrink-0 place-items-center rounded-[13px] text-xl font-semibold ${accentClass}`}>
            {projectInitial(project.name)}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-xl font-semibold tracking-normal text-[#2e3037]">{project.name}</h2>
            <p className="mt-1 truncate font-mono text-base text-[#a5a9b4]">{projectSlug(project)}</p>
          </div>
        </div>
        <div className="pointer-events-auto relative shrink-0">
          <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`${project.name} 项目操作`}
                onClick={(event) => event.stopPropagation()}
                className="grid h-9 w-9 place-items-center rounded-full text-[#a4a8b2] opacity-70 transition hover:bg-[#f1f2f6] hover:text-[#4f5563] hover:opacity-100 focus-visible:bg-[#f1f2f6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5b5bd6]/20 group-hover:opacity-100 data-[state=open]:bg-[#f1f2f6] data-[state=open]:opacity-100"
              >
                <MoreHorizontal size={22} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="min-w-36 border-[#e1e2e7] bg-white text-[#4f5563] shadow-[0_14px_36px_rgba(15,23,42,0.18)]">
              <DropdownMenuItem onSelect={onRename}>
                <Pencil size={15} />
                重命名
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onExport}>
                <Download size={15} />
                导出项目
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={onDelete} className="text-red-600 focus:bg-red-50 focus:text-red-700">
                <Trash2 size={15} />
                删除项目
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <p className="pointer-events-none relative z-10 mt-7 line-clamp-2 min-h-[3.5rem] text-base leading-7 text-[#727783]">
        {project.description || "暂无项目描述。"}
      </p>

      <div className="pointer-events-none relative z-10 mt-auto border-t border-[#ececf0] pt-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className={`rounded-[8px] border px-3 py-1.5 text-base font-medium ${summary.className}`}>
              {badgeLabel}
            </span>
            <span className="text-base text-[#a2a6b1]">{taskCount} 个任务</span>
          </div>
          <span className="text-base text-[#a2a6b1]">{formatRelativeTime(project.created_at)}</span>
        </div>
      </div>
    </article>
  )
}

function CreateProjectDialog({
  projectNameInput,
  projectRequirement,
  uploadedFiles,
  isDragOver,
  isPending,
  fileInputRef,
  folderInputRef,
  onProjectNameChange,
  onProjectRequirementChange,
  onAddFiles,
  onRemoveFile,
  onDragOverChange,
  onClose,
  onSubmit,
}: {
  projectNameInput: string
  projectRequirement: string
  uploadedFiles: File[]
  isDragOver: boolean
  isPending: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  folderInputRef: React.RefObject<HTMLInputElement | null>
  onProjectNameChange: (value: string) => void
  onProjectRequirementChange: (value: string) => void
  onAddFiles: (files: FileList | File[]) => void
  onRemoveFile: (index: number) => void
  onDragOverChange: (value: boolean) => void
  onClose: () => void
  onSubmit: () => void
}) {
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!isPending) onSubmit()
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
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/10 p-5 sm:items-center">
      <button type="button" aria-label="关闭新建项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={handleSubmit}
        className="relative my-6 max-h-[calc(100vh-3rem)] w-full max-w-[840px] overflow-y-auto rounded-[22px] bg-white p-10 shadow-[0_26px_80px_rgba(24,24,27,0.20)]"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-[#9ca1ad] hover:bg-[#f2f3f6] hover:text-[#4f5563]"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <div>
          <h2 className="text-[28px] font-semibold tracking-normal text-[#24262d]">新建项目</h2>
          <p className="mt-3 text-xl leading-8 text-[#858996]">填写信息，智能体会据此在 Gitea 建立仓库与初始化卡片。</p>
        </div>

        <div className="mt-8 grid gap-7">
          <label className="grid gap-3">
            <span className="text-lg font-medium text-[#333640]">项目名称</span>
            <input
              value={projectNameInput}
              onChange={(event) => onProjectNameChange(event.target.value)}
              placeholder="住宿登记"
              className="min-h-14 rounded-[12px] border border-[#d8dae1] bg-white px-5 text-xl text-[#30323a] outline-none focus:border-[#aaaaf2] focus:ring-4 focus:ring-[#5b5bd6]/15"
            />
          </label>

          <label className="grid gap-3">
            <span className="text-lg font-medium text-[#333640]">项目描述</span>
            <textarea
              value={projectRequirement}
              onChange={(event) => onProjectRequirementChange(event.target.value)}
              placeholder="开发一个民宿用户登记系统，支持用户无需登录填写住宿信息，并提供管理员登录后查看。需前后端 + 登记 API + 文档。"
              className="min-h-32 resize-none rounded-[12px] border border-[#d8dae1] bg-white px-5 py-4 text-xl leading-8 text-[#30323a] outline-none focus:border-[#aaaaf2] focus:ring-4 focus:ring-[#5b5bd6]/15"
            />
          </label>

          <div>
            <div className="mb-3 flex items-center gap-2">
              <span className="text-lg font-medium text-[#333640]">项目文件</span>
              <span className="text-lg text-[#a2a6b1]">· 选填</span>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                if (event.target.files) onAddFiles(event.target.files)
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
                if (event.target.files) onAddFiles(event.target.files)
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
                const dataTransfer = event.dataTransfer
                void collectDroppedFiles(dataTransfer).then((files) => {
                  if (files.length > 0) onAddFiles(files)
                })
              }}
              className={`flex min-h-[240px] w-full flex-col items-center justify-center rounded-[14px] border border-dashed px-6 py-9 text-center transition-colors ${
                isDragOver ? "border-[#5b5bd6] bg-[#f4f4ff]" : "border-[#d5d7df] bg-[#fbfbfc] hover:border-[#aaaaf2]"
              }`}
            >
              <span className="grid h-14 w-14 place-items-center rounded-[14px] border border-[#e4e5ee] bg-white text-[#5b5bd6] shadow-sm">
                <Upload size={27} />
              </span>
              <span className="mt-7 text-xl font-semibold text-[#3a3d46]">把文件或整个项目文件夹拖到这里</span>
              <span className="mt-2 text-lg text-[#a0a4ae]">拖放同时支持文件与文件夹 · 或从下方选择</span>
              <div className="mt-7 flex flex-wrap justify-center gap-4">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-12 items-center gap-3 rounded-[12px] border border-[#d1d4dc] bg-white px-6 text-lg font-semibold text-[#4f5563] shadow-sm hover:bg-[#f5f6f8]"
                >
                  <FileText size={18} />
                  选择文件
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="inline-flex h-12 items-center gap-3 rounded-[12px] border border-[#d1d4dc] bg-white px-6 text-lg font-semibold text-[#4f5563] shadow-sm hover:bg-[#f5f6f8]"
                >
                  <FolderOpen size={18} />
                  选择文件夹
                </button>
              </div>
            </div>

            <div className="mt-5 flex items-center gap-2 text-base text-[#9ca1ad]">
              <Info size={17} />
              <span>文件夹按目录结构整体上传，自动忽略 .git / node_modules · 单文件 ≤ 25 MB</span>
            </div>

            {uploadedEntries.length > 0 ? (
              <div className="mt-5 grid max-h-56 gap-3 overflow-y-auto">
                {uploadedEntries.map((entry) => (
                  <div
                    key={entry.key}
                    className="flex min-h-[74px] items-center justify-between gap-4 rounded-[12px] border border-[#e1e2e7] bg-white px-4 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-4">
                      <span
                        className={`grid h-12 w-12 shrink-0 place-items-center rounded-[12px] ${
                          entry.type === "folder" ? "bg-[#f1f0ff] text-[#5b5bd6]" : "bg-[#f4f5f7] text-[#6f7480]"
                        }`}
                      >
                        {entry.type === "folder" ? <FolderOpen size={23} /> : <FileText size={23} />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-lg font-medium text-[#333640]">{entry.name}</div>
                        <div className="mt-0.5 text-base text-[#9ca1ad]">
                          {entry.type === "folder" ? `保留目录结构 · ${entry.fileCount} 个文件` : "单文件"} ·{" "}
                          {formatFileSize(entry.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeUploadedEntry(entry)}
                      className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[#9ca1ad] hover:bg-[#f2f3f6] hover:text-[#4f5563]"
                      aria-label="移除文件"
                    >
                      <X size={18} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-12 rounded-[11px] border border-[#d8dae1] px-6 text-base font-medium text-[#6b7280] hover:bg-[#f5f6f8]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={isPending}
            className="inline-flex h-12 items-center justify-center gap-2 rounded-[11px] bg-[#5b5bd6] px-7 text-base font-semibold text-white shadow-[0_8px_18px_rgba(72,72,190,0.26)] hover:bg-[#4f4fc7] disabled:opacity-60"
          >
            {isPending ? <Loader2 size={19} className="animate-spin" /> : <Plus size={19} />}
            交给智能体创建
          </button>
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/10 p-4">
      <button type="button" aria-label="关闭重命名项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={handleSubmit}
        className="relative w-full max-w-[560px] rounded-[18px] bg-white p-8 shadow-[0_26px_80px_rgba(24,24,27,0.22)]"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-[#9ca1ad] hover:bg-[#f2f3f6] hover:text-[#4f5563]"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-[#24262d]">重命名项目</h2>

        <div className="mt-7 grid gap-5">
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-[#333640]">项目名称</span>
            <input
              value={projectName}
              onChange={(event) => onNameChange(event.target.value)}
              className="min-h-12 rounded-[11px] border border-[#d8dae1] bg-white px-4 text-base text-[#30323a] outline-none focus:border-[#aaaaf2] focus:ring-4 focus:ring-[#5b5bd6]/15"
            />
          </label>
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-[#333640]">项目描述</span>
            <textarea
              value={projectDescription}
              onChange={(event) => onDescriptionChange(event.target.value)}
              className="min-h-28 resize-none rounded-[11px] border border-[#d8dae1] bg-white px-4 py-3 text-base leading-7 text-[#30323a] outline-none focus:border-[#aaaaf2] focus:ring-4 focus:ring-[#5b5bd6]/15"
            />
          </label>
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-[10px] border border-[#d8dae1] px-5 text-base font-medium text-[#6b7280] hover:bg-[#f5f6f8]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!projectName.trim() || isPending}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-[10px] bg-[#5b5bd6] px-6 text-base font-semibold text-white shadow-[0_8px_18px_rgba(72,72,190,0.22)] hover:bg-[#4f4fc7] disabled:opacity-60"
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
  isPending,
  onClose,
  onConfirm,
}: {
  project: AppDevProject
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/10 p-4">
      <button type="button" aria-label="关闭删除项目" className="absolute inset-0 cursor-default" onClick={onClose} />
      <div className="relative w-full max-w-[500px] rounded-[18px] bg-white p-8 shadow-[0_26px_80px_rgba(24,24,27,0.22)]">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-[#9ca1ad] hover:bg-[#f2f3f6] hover:text-[#4f5563]"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <h2 className="text-2xl font-semibold tracking-normal text-[#24262d]">删除项目</h2>
        <p className="mt-4 text-base leading-7 text-[#6f7480]">
          删除后将移除「{project.name}」及其所有项目数据，此操作不可撤销。
        </p>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-[10px] border border-[#d8dae1] px-5 text-base font-medium text-[#6b7280] hover:bg-[#f5f6f8]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={onConfirm}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-[10px] bg-red-600 px-6 text-base font-semibold text-white shadow-[0_8px_18px_rgba(220,38,38,0.22)] hover:bg-red-700 disabled:opacity-60"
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
    <div className="flex min-h-[360px] flex-col items-center justify-center rounded-[16px] border border-dashed border-[#d8dae1] bg-[#fbfbfc] text-center">
      <CheckCircle2 size={36} className="text-[#a2a6b1]" />
      <h2 className="mt-4 text-xl font-semibold text-[#30323a]">暂无项目</h2>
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
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 2xl:grid-cols-3">
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="min-h-[240px] rounded-[16px] border border-[#e4e5ea] bg-white p-7">
          <div className="flex items-center gap-4">
            <div className="h-12 w-12 rounded-[13px] bg-[#eceef3]" />
            <div className="space-y-3">
              <div className="h-5 w-32 rounded bg-[#eceef3]" />
              <div className="h-4 w-44 rounded bg-[#f0f1f4]" />
            </div>
          </div>
          <div className="mt-8 space-y-3">
            <div className="h-4 rounded bg-[#f0f1f4]" />
            <div className="h-4 w-2/3 rounded bg-[#f0f1f4]" />
          </div>
          <div className="mt-10 flex items-center justify-between border-t border-[#ececf0] pt-5">
            <CalendarClock size={18} className="text-[#d0d2d8]" />
            <div className="h-4 w-20 rounded bg-[#f0f1f4]" />
          </div>
        </div>
      ))}
    </div>
  )
}
