import {
  apiFetchResponse,
  appDevTemplatesApi,
  getSocket,
  sessionsApi,
  trackEvent,
  useSessionStore,
  type MessageContent,
} from "@/agent"
import {
  ChatInput,
  type ChatSendOptions,
  type ComposerAttachment,
} from "@/agent/components/chat"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { MobileFactoryPanelDrawer } from "@/components/mobile/factory/MobileFactoryPanelDrawer"
import {
  MobileFactoryNavigationLoading,
  startMobileFactoryNavigation,
} from "@/components/mobile/factory/MobileFactoryNavigationLoading"
import { useMediaQuery } from "@/hooks/use-media-query"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import {
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Home,
  Image as ImageIcon,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Play,
  Plus,
  Search,
  Pin,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { ExportProjectDialog, ImportProjectDialog } from "./ProjectImportExport"
import { MemberPicker } from "./MemberPicker"
import { useAuthStore } from "@/agent/stores/auth-store"
import { WorkspaceImportDialog, type WorkspaceImportMode } from "./WorkspaceImportDialog"
import {
  formatProjectUploadSize,
  MAX_PROJECT_UPLOAD_FILES,
  MAX_PROJECT_UPLOAD_FILE_SIZE,
} from "./project-upload"
import {
  isHiddenProjectHistoryTurn,
  isSystemGeneratedPrompt,
  turnTextSummary,
} from "./project-history"
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { toast } from "sonner"
import { useLocation, useRoute, useSearch } from "wouter"

const APP_DEV_SOLUTION_ID = "app-dev"
const API = "/api/agent-board"

interface AppDevProject {
  id: number
  name: string
  description: string
  workspace_path: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
  is_favorite: boolean
  initialization_session_id?: string
  user_id?: string
  owner_username?: string | null
  owner_display_name?: string | null
}

interface AppDevTask {
  id: number
  status: "todo" | "running" | "review" | "done" | "archive"
  assignee_user_id: string | null
  origin_owner_user_id: string | null
  session_id: string | null
}

interface AssignableUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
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

interface AppDevDraft {
  id: string
  title: string
  createdAt: string
}

interface AppDevProjectHistoryItem {
  id: string
  project_id: number
  session_id: string
  anchor_turn_id: string | null
  session_type: string
  biz_role_id: string
  summary: string
  created_at: string
  sequence: number
}

interface UploadedFileEntry {
  key: string
  type: "folder" | "file"
  name: string
  fileCount: number
  size: number
  indices: number[]
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value)
}

function toProject(raw: unknown): AppDevProject | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  const id = Number(item.id)
  if (!Number.isFinite(id)) return null
  const status = toText(item.status)
  return {
    id,
    name: toText(item.name) || `项目 ${id}`,
    description: toText(item.description),
    workspace_path: toText(item.workspace_path),
    status: status === "running" || status === "stopped" ? status : "pending",
    created_at: toText(item.created_at),
    updated_at: toText(item.updated_at),
    is_favorite: item.is_favorite === true || item.is_favorite === 1,
    initialization_session_id: toText(item.initialization_session_id) || undefined,
    user_id: toText(item.user_id) || undefined,
    owner_username: typeof item.owner_username === "string" ? item.owner_username : null,
    owner_display_name:
      typeof item.owner_display_name === "string" ? item.owner_display_name : null,
  }
}

function toTask(raw: unknown): AppDevTask | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  const id = Number(item.id)
  if (!Number.isFinite(id)) return null
  const status = toText(item.status)
  return {
    id,
    status:
      status === "running" ||
      status === "review" ||
      status === "done" ||
      status === "archive"
        ? status
        : "todo",
    assignee_user_id: typeof item.assignee_user_id === "string" ? item.assignee_user_id : null,
    origin_owner_user_id:
      typeof item.origin_owner_user_id === "string" ? item.origin_owner_user_id : null,
    session_id: typeof item.session_id === "string" && item.session_id ? item.session_id : null,
  }
}

async function fetchProjects(): Promise<AppDevProject[]> {
  const resp = await apiFetchResponse(`${API}/projects`)
  if (!resp.ok) throw new Error("项目列表加载失败")
  const data: unknown = await resp.json()
  return Array.isArray(data) ? data.map(toProject).filter((item): item is AppDevProject => Boolean(item)) : []
}

async function fetchProjectTasks(projectId: number): Promise<AppDevTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? data.map(toTask).filter((item): item is AppDevTask => Boolean(item)) : []
}

async function fetchProjectSessions(projectId: number): Promise<AppDevProjectSession[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

interface FactoryDraftSession {
  session_id: string
  label: string
  created_at: string
}

async function fetchFactoryDrafts(): Promise<FactoryDraftSession[]> {
  const resp = await apiFetchResponse(`${API}/drafts`)
  if (!resp.ok) throw new Error("读取草稿失败")
  return resp.json()
}

async function fetchAssignableUsers(): Promise<AssignableUser[]> {
  const resp = await apiFetchResponse(`${API}/assignable-users`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as AssignableUser[]) : []
}

async function createAppDevProject(
  payload: {
    description: string
    create_mode: "blank"
    model?: string
    enable_thinking?: boolean
    member_user_ids?: string[]
    template_name?: string
    original_requirement?: string
  },
  files?: File[],
  importZip?: File,
): Promise<AppDevProject> {
  const formData = new FormData()
  formData.append("description", payload.description)
  formData.append("create_mode", payload.create_mode)
  if (payload.model) formData.append("model", payload.model)
  if (payload.enable_thinking != null) {
    formData.append("enable_thinking", String(payload.enable_thinking))
  }
  if (payload.member_user_ids && payload.member_user_ids.length > 0) {
    formData.append("member_user_ids", JSON.stringify(payload.member_user_ids))
  }
  if (payload.template_name) formData.append("template_name", payload.template_name)
  if (payload.original_requirement) {
    formData.append("original_requirement", payload.original_requirement)
  }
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

// 后端接口和 is_favorite 字段沿用旧名，界面上一律称「置顶」。
async function setProjectPinned(id: number, isPinned: boolean): Promise<AppDevProject> {
  const resp = await apiFetchResponse(`${API}/projects/${id}/favorite`, {
    method: isPinned ? "PUT" : "DELETE",
  })
  if (!resp.ok) throw new Error(isPinned ? "置顶失败" : "取消置顶失败")
  const project = toProject(await resp.json())
  if (!project) throw new Error("项目状态读取失败")
  return project
}

function markFactorySessionInitializing(sessionId: string) {
  if (typeof window === "undefined") return
  localStorage.setItem(`factory-session-initializing:${sessionId}`, String(Date.now()))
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
      .map((file) => `${getFilePath(file)}（${formatProjectUploadSize(file.size)}）`)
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
  const folder = project.workspace_path.split("/").filter(Boolean).at(-1)
  return folder || `project-${project.id}`
}

interface FactoryTemplate {
  id: string
  badge: string
  badgeColor?: string | null
  title: string
  catLabel: string
  categoryId?: string
  stack: string
  stackItems: string[]
  fit: string
  fitItems: string[]
  tags: string[]
  tagline: string
  descLead: string
  descBody: string
  included: string[]
  coverUrl?: string
  difficulty?: string | null
  estimatedMinutes?: number | null
}

type HubTemplateSummary = Awaited<ReturnType<typeof appDevTemplatesApi.list>>["items"][number]

function firstTextChar(text: string, fallback = "模") {
  return Array.from(text.trim())[0] ?? fallback
}

function hubTemplateToFactoryTemplate(template: HubTemplateSummary): FactoryTemplate {
  const stackItems = template.meta.stack.filter(Boolean)
  const fitItems = template.meta.fit.filter(Boolean)
  const tags = template.meta.tags.filter(Boolean)
  const stack = stackItems.length > 0 ? stackItems.join(" + ") : template.category.label
  const fit = fitItems.length > 0 ? fitItems.slice(0, 3).join(" / ") : template.category.label
  const tagline = template.summary || template.title
  const included = [
    ...stackItems.slice(0, 4),
    ...fitItems.slice(0, 3),
    ...tags.slice(0, 3),
  ].filter(Boolean)
  return {
    id: template.slug,
    badge: template.badge?.text || firstTextChar(template.title),
    badgeColor: template.badge?.color,
    title: template.title,
    catLabel: template.category.label,
    categoryId: template.category.id,
    stack,
    stackItems,
    fit,
    fitItems,
    tags,
    tagline,
    descLead: tagline,
    descBody: tagline,
    included: included.length > 0 ? Array.from(new Set(included)) : ["模板代码", "项目说明", "初始化资料"],
    coverUrl: template.cover ? appDevTemplatesApi.getMediaUrl(template.slug, template.cover) : undefined,
    difficulty: template.meta.difficulty,
    estimatedMinutes: template.meta.estimated_minutes,
  }
}

const DIFFICULTY_LABELS: Record<string, string> = {
  easy: "简单",
  medium: "中等",
  advanced: "进阶",
}

const CAPABILITY_LABELS: Record<string, string> = {
  agent_workflow: "智能体流程",
  rule_validation: "规则校验",
  schedule_optimization: "排班优化",
  step_trace: "过程留痕",
  report_export: "报告导出",
  dashboard: "数据看板",
  data_source: "数据接入",
}

function difficultyLabel(value?: string | null) {
  if (!value) return ""
  return DIFFICULTY_LABELS[value] ?? value
}

function formatMinutes(minutes?: number | null) {
  return minutes ? `约 ${minutes} 分钟` : ""
}

function capabilityLabel(value: string) {
  return CAPABILITY_LABELS[value] ?? value.replaceAll("_", " ")
}

function compactText(items: Array<string | undefined | null>, fallback = "模板") {
  const value = items.find((item) => item?.trim())
  return value?.trim() ?? fallback
}

const TEMPLATE_PROMPT_CHIPS = ["值班排班系统", "巡检工单", "客户管理 CRM", "数据看板"]

async function fetchProjectHistoryItems(projectId: number): Promise<AppDevProjectHistoryItem[]> {
  const sessions = (await fetchProjectSessions(projectId)).filter(
    (session) => session.session_type !== "agent_board_task",
  )
  const itemGroups = await Promise.all(
    sessions.map(async (session) => {
      try {
        const [turns, detail] = await Promise.all([
          sessionsApi.getSessionTurns(session.session_id),
          sessionsApi.getSession(session.session_id),
        ])
        const userTurns = turns.filter(
          (turn) =>
            turn.loop_id === "root" &&
            turn.role === "user" &&
            turn.turn_id &&
            turn.blocks?.some((block) => block.type === "text") &&
            !isHiddenProjectHistoryTurn(turn) &&
            !isSystemGeneratedPrompt(turnTextSummary(turn)),
        )
        const latestTurn = userTurns.at(-1)
        const summary =
          detail.intent.trim() ||
          (latestTurn ? turnTextSummary(latestTurn) : "") ||
          session.label
        if (!summary) return []
        return [
          {
            id: session.session_id,
            project_id: session.project_id,
            session_id: session.session_id,
            anchor_turn_id: latestTurn?.turn_id ?? null,
            session_type: session.session_type,
            biz_role_id: session.biz_role_id,
            summary,
            created_at: latestTurn?.started_at || session.created_at,
            sequence: latestTurn?.sequence ?? 0,
          },
        ]
      } catch {
        return []
      }
    }),
  )
  return itemGroups.flat().sort((a, b) => {
    const timeDelta = Date.parse(b.created_at) - Date.parse(a.created_at)
    if (timeDelta !== 0) return timeDelta
    return b.sequence - a.sequence
  })
}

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
  const redirectedFromNew = new URLSearchParams(useSearch()).get("entry") === "new"
  const entryTrackedRef = useRef(false)
  const [isProjectListRoute] = useRoute("/projects/list")
  const [isTemplateCenterRoute] = useRoute("/projects/templates")
  const [, templateDetailParams] = useRoute("/projects/templates/:templateId")
  const queryClient = useQueryClient()
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<"created" | "name">("created")
  const [selectedTemplateId, setSelectedTemplateId] = useState("")
  const detailTemplateId = templateDetailParams?.templateId ?? null
  const factoryActiveSection: "home" | "projects" | "templates" = isProjectListRoute
    ? "projects"
    : isTemplateCenterRoute || detailTemplateId
      ? "templates"
      : "home"
  const [createOpen, setCreateOpen] = useState(false)
  const [openMenuProjectId, setOpenMenuProjectId] = useState<number | null>(null)
  const [editingProject, setEditingProject] = useState<AppDevProject | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [deletingProject, setDeletingProject] = useState<AppDevProject | null>(null)
  const [infoProject, setInfoProject] = useState<AppDevProject | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [projectRequirement, setProjectRequirement] = useState("")
  const [memberUserIds, setMemberUserIds] = useState<string[]>([])
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const currentUserId = useAuthStore((s) => s.user?.id)
  const assignableUsersQuery = useQuery({
    queryKey: ["agent-board", "assignable-users"],
    queryFn: fetchAssignableUsers,
    staleTime: 60_000,
  })
  const [uploadError, setUploadError] = useState("")
  const [submitError, setSubmitError] = useState("")
  const [isAwaitingUploadSelection, setIsAwaitingUploadSelection] = useState(false)
  const [isParsingUpload, setIsParsingUpload] = useState(false)
  const [importZipFile, setImportZipFile] = useState<File | null>(null)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const isParsingUploadRef = useRef(false)

  useEffect(() => {
    clearActiveSession()
    // /projects/new 会立刻重定向到 /projects，入口只在重定向之后记一次，
    // 来源由重定向带上的 entry 参数还原，避免同一次访问被计成两条。
    if (isNewRoute) return
    // 页面内切换首页/项目/模板不算新的入口，只在进入软件工厂时记一次。
    if (entryTrackedRef.current) return
    entryTrackedRef.current = true
    trackEvent("factory_entry_opened", {
      source: redirectedFromNew
        ? "new"
        : isProjectListRoute
          ? "list"
          : isTemplateCenterRoute
            ? "template"
            : "default",
    })
  }, [
    clearActiveSession,
    isNewRoute,
    isProjectListRoute,
    isTemplateCenterRoute,
    redirectedFromNew,
  ])

  useEffect(() => {
    if (isNewRoute) {
      navigate("/projects?entry=new", { replace: true })
    }
  }, [isNewRoute, navigate])

  useEffect(() => {
    if (!isTemplateCenterRoute) return
    window.setTimeout(() => {
      document.getElementById("factory-templates-section")?.scrollIntoView({ block: "start" })
    }, 0)
  }, [isTemplateCenterRoute])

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

  const hubTemplatesQuery = useQuery({
    queryKey: ["app-dev", "templates"],
    queryFn: () => appDevTemplatesApi.list({ limit: 100 }),
    staleTime: 5 * 60 * 1000,
  })

  const templates = useMemo(() => {
    const items = hubTemplatesQuery.data?.items ?? []
    return items.map(hubTemplateToFactoryTemplate)
  }, [hubTemplatesQuery.data?.items])

  useEffect(() => {
    if (templates.length === 0) return
    if (!templates.some((template) => template.id === selectedTemplateId)) {
      setSelectedTemplateId(templates[0]?.id ?? "")
    }
  }, [selectedTemplateId, templates])

  const projects = projectsQuery.data ?? []
  // 草稿判定由后端 /drafts 给出（已排除加入项目的会话和后台会话），
  // 前端不再按项目会话列表反推，避免加载期或某个项目请求失败时把项目对话误标成草稿。
  const draftSessionsQuery = useQuery({
    queryKey: ["agent-board", "drafts"],
    queryFn: fetchFactoryDrafts,
  })
  const drafts = useMemo<AppDevDraft[]>(
    () =>
      (draftSessionsQuery.data ?? [])
        .map((session) => ({
          id: session.session_id,
          title: session.label?.trim() || "未命名",
          createdAt: session.created_at,
        }))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [draftSessionsQuery.data],
  )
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

  const sidebarProjects = useMemo(() => projects.slice(0, 3), [projects])
  const pinnedProjects = useMemo(
    () => projects.filter((project) => project.is_favorite),
    [projects],
  )
  const sidebarHistoryQueries = useQueries({
    queries: sidebarProjects.map((project) => ({
      queryKey: ["agent-board", "project-history", project.id, "sidebar"],
      queryFn: () => fetchProjectHistoryItems(project.id),
      enabled: sidebarProjects.length > 0,
      staleTime: 30_000,
    })),
  })
  const historyItemsByProjectId = useMemo(() => {
    const map = new Map<number, AppDevProjectHistoryItem[]>()
    sidebarProjects.forEach((project, index) => {
      map.set(project.id, sidebarHistoryQueries[index]?.data ?? [])
    })
    return map
  }, [sidebarProjects, sidebarHistoryQueries])

  const resetCreateForm = useCallback(() => {
    setProjectRequirement("")
    setMemberUserIds([])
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
          description: projectRequirement.trim(),
          create_mode: "blank",
          member_user_ids: memberUserIds,
        },
        uploadedFiles.length > 0 ? uploadedFiles : undefined,
      )
    },
    onSuccess: async (project) => {
      const now = new Date().toISOString()
      if (project.initialization_session_id) {
        markFactorySessionInitializing(project.initialization_session_id)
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
          : factoryProjectPath(project.id),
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
      return createAppDevProject(
        { description: "", create_mode: "blank" },
        undefined,
        importZipFile,
      )
    },
    onSuccess: async (project) => {
      const now = new Date().toISOString()
      if (project.initialization_session_id) {
        markFactorySessionInitializing(project.initialization_session_id)
        useSessionStore.getState().registerCreatedSession(
          { id: project.initialization_session_id, intent: project.name, status: "created", created_at: now, updated_at: now, solution_id: APP_DEV_SOLUTION_ID },
          "executing",
        )
        useSessionStore.getState().setMode(project.initialization_session_id, "executing")
      }
      setImportDialogOpen(false)
      setImportZipFile(null)
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      navigate(
        project.initialization_session_id
          ? `/p/${project.id}/chat/${project.initialization_session_id}`
          : factoryProjectPath(project.id),
      )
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

  const pinMutation = useMutation({
    mutationFn: (payload: { id: number; isPinned: boolean }) =>
      setProjectPinned(payload.id, payload.isPinned),
    onSuccess: async (project) => {
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      toast.success(project.is_favorite ? "已置顶项目" : "已取消置顶")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "操作失败")
    },
  })

  const useTemplateCreateMutation = useMutation({
    mutationFn: async ({
      template,
      originalRequirement,
    }: {
      template: FactoryTemplate
      originalRequirement: string
    }) => {
      const response = await apiFetchResponse(
        `/api/app-dev/templates/${encodeURIComponent(template.id)}/download`,
      )
      if (!response.ok) {
        const body = await response.json().catch(() => ({ detail: "模板下载失败" }))
        throw new Error(body.detail ?? "模板下载失败")
      }
      const blob = await response.blob()
      const file = new File([blob], `${template.id}.zip`, { type: "application/zip" })
      return createAppDevProject(
        {
          description: template.tagline,
          create_mode: "blank",
          template_name: template.title,
          original_requirement: originalRequirement,
        },
        undefined,
        file,
      )
    },
    onSuccess: async (project) => {
      const now = new Date().toISOString()
      if (project.initialization_session_id) {
        markFactorySessionInitializing(project.initialization_session_id)
        useSessionStore.getState().registerCreatedSession(
          { id: project.initialization_session_id, intent: project.name, status: "created", created_at: now, updated_at: now, solution_id: APP_DEV_SOLUTION_ID },
          "executing",
        )
        useSessionStore.getState().setMode(project.initialization_session_id, "executing")
      }
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      toast.success("已基于模板创建项目")
      navigate(
        project.initialization_session_id
          ? `/p/${project.id}/chat/${project.initialization_session_id}`
          : factoryProjectPath(project.id),
      )
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "模板创建失败")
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

  const selectedTemplate = useMemo(
    () => templates.find((template) => template.id === selectedTemplateId) ?? templates[0],
    [selectedTemplateId, templates],
  )
  const detailTemplate = useMemo(
    () => templates.find((template) => template.id === detailTemplateId) ?? null,
    [detailTemplateId, templates],
  )

  const openTemplateCreate = useCallback(
    (template: FactoryTemplate) =>
      useTemplateCreateMutation.mutate({
        template,
        originalRequirement: projectRequirement.trim(),
      }),
    [projectRequirement, useTemplateCreateMutation],
  )

  const visibleProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const filtered = keyword
      ? projects.filter((project) => {
          const haystack = `${project.name} ${project.description} ${projectSlug(project)}`.toLowerCase()
          return haystack.includes(keyword)
        })
      : projects

    // 置顶的项目永远排在最前，排序方式只决定其余项目之间的次序。
    return [...filtered].sort((a, b) => {
      if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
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

  const openFactoryHome = useCallback(() => {
    navigate("/projects")
    window.setTimeout(() => {
      document.getElementById("factory-hero-section")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }, 0)
  }, [navigate])

  const openProjectsPage = useCallback(() => {
    navigate("/projects/list")
  }, [navigate])

  const openTemplatesPage = useCallback(() => {
    navigate("/projects/templates")
    window.setTimeout(() => {
      document.getElementById("factory-templates-section")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }, 0)
  }, [navigate])

  const openProjectHome = useCallback(
    (projectId: number) => navigate(factoryProjectPath(projectId)),
    [navigate],
  )

  const showProjectPage = !detailTemplateId && factoryActiveSection === "projects"

  return (
    <div className="h-screen overflow-hidden bg-background text-foreground">
      <div className="flex h-screen w-full">
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden bg-[#f3f4f7] dark:bg-[#0b0c0f]">
          <SoftwareFactoryLayout
            active={factoryActiveSection}
            templates={templates}
            projects={projects}
            drafts={drafts}
            projectHistoryItems={historyItemsByProjectId}
            pinnedProjects={pinnedProjects}
            onOpenProject={openProjectHome}
            onOpenDraft={(sessionId) => navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${sessionId}`)}
            onOpenHistoryItem={(projectId, item) => navigate(`/p/${projectId}/chat/${item.session_id}${item.anchor_turn_id ? `?turn=${encodeURIComponent(item.anchor_turn_id)}` : "?focus=start"}`)}
            onOpenHome={openFactoryHome}
            onOpenProjects={openProjectsPage}
            onOpenTemplates={openTemplatesPage}
            onCreateConversation={async (projectId) => {
              try {
                const sessionId = await createProjectConversation(projectId, "")
                const now = new Date().toISOString()
                useSessionStore.getState().registerCreatedSession(
                  {
                    id: sessionId,
                    intent: "",
                    status: "created",
                    created_at: now,
                    updated_at: now,
                    solution_id: APP_DEV_SOLUTION_ID,
                    biz_role_id: "default",
                    is_persistent: true,
                  },
                  "executing",
                )
                queryClient.setQueryData<AppDevProjectSession[]>(
                  ["agent-board", "sessions", String(projectId)],
                  (current) => [
                    {
                      id: 0,
                      project_id: projectId,
                      session_id: sessionId,
                      session_type: "conversation",
                      label: "未命名",
                      solution_id: APP_DEV_SOLUTION_ID,
                      biz_role_id: "default",
                      created_at: now,
                    },
                    ...(current ?? []).filter((session) => session.session_id !== sessionId),
                  ],
                )
                navigate(`/p/${projectId}/chat/${sessionId}?focus=start`)
                void queryClient.invalidateQueries({
                  queryKey: ["agent-board", "sessions", String(projectId)],
                })
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "创建项目对话失败")
                throw error
              }
            }}
            onOpenSession={(projectId, sessionId) => navigate(`/p/${projectId}/chat/${sessionId}?focus=start`)}
            onRenameSession={async (projectId, sessionId, title) => {
              const updated = await sessionsApi.updateSession(sessionId, { intent: title })
              useSessionStore.getState().patchSession(sessionId, {
                intent: updated.intent,
                updated_at: updated.updated_at,
              })
              queryClient.setQueryData<AppDevProjectSession[]>(
                ["agent-board", "sessions", String(projectId)],
                (sessions) =>
                  sessions?.map((session) =>
                    session.session_id === sessionId ? { ...session, label: title } : session,
                  ),
              )
            }}
            onRemoveSession={async (projectId, sessionId) => {
              try {
                await deleteProjectSession(projectId, sessionId)
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "删除对话失败")
                return
              }
              await queryClient.invalidateQueries({
                queryKey: ["agent-board", "sessions", String(projectId)],
              })
            }}
          >
          {detailTemplate ? (
            <SoftwareFactoryTemplateDetail
              template={detailTemplate}
              onBack={() => navigate("/projects/templates")}
              onUseTemplate={openTemplateCreate}
            />
          ) : detailTemplateId && hubTemplatesQuery.isLoading ? (
            <FactoryTemplateDetailLoading />
          ) : detailTemplateId ? (
            <SoftwareFactoryTemplateNotFound
              templateId={detailTemplateId}
              onBack={() => navigate("/projects/templates")}
            />
          ) : showProjectPage ? null : (
            <SoftwareFactoryTemplateCenter
              templates={templates}
              selectedTemplate={selectedTemplate}
              templatesLoading={hubTemplatesQuery.isLoading}
              templatesError={hubTemplatesQuery.isError}
              projects={projects}
              projectsLoading={projectsQuery.isPending}
              drafts={drafts}
              draftsLoading={draftSessionsQuery.isPending}
              onOpenDraft={(sessionId) => {
                trackEvent("factory_draft_resumed")
                navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${sessionId}`)
              }}
              onSaveDraft={(sessionId) => {
                // 是否真的保存成功由草稿页的项目关联查询确认。
                getSocket().send(
                  sessionId,
                  "请把当前成果保存为一个长期维护的软件工厂项目。请先读取 project-management Skill，并严格按照 Skill 的流程执行。",
                  "executing",
                )
                navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${sessionId}`)
              }}
              onDeleteDraft={async (sessionId) => {
                const draft = drafts.find((item) => item.id === sessionId)
                const confirmed = window.confirm(
                  `删除草稿「${draft?.title ?? "未命名"}」会同时删除它的全部文件，且无法恢复。确认删除吗？`,
                )
                if (!confirmed) return
                try {
                  await useSessionStore
                    .getState()
                    .deleteSession(sessionId, { deleteWorkspace: true })
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : "删除草稿失败")
                  return
                }
                await queryClient.invalidateQueries({
                  queryKey: ["agent-board", "drafts"],
                })
              }}
              tasksByProjectId={tasksByProjectId}
              onOpenProject={openProjectHome}
              onOpenProjects={openProjectsPage}
              onSelectTemplate={setSelectedTemplateId}
              onOpenTemplateDetail={(template) => {
                navigate(`/projects/templates/${encodeURIComponent(template.id)}`)
              }}
              draftRequirement={projectRequirement}
              onDraftRequirementChange={setProjectRequirement}
              onPromptChip={(text) => {
                setProjectRequirement(`帮我做一个${text}，先搭好可运行版本，再根据使用反馈继续完善。`)
              }}
            />
          )}

          {showProjectPage ? (
          <section id="factory-projects-section" className="factory-projects-section min-h-full scroll-mt-4 bg-background px-6 py-6">
            <div className="factory-projects-header mb-4 flex flex-wrap items-end justify-between gap-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h2 className="text-xl font-semibold tracking-normal text-foreground">项目</h2>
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

              <div className="factory-projects-toolbar flex flex-wrap items-center gap-2.5">
                <label className="factory-project-search flex h-9 w-[280px] max-w-full items-center gap-2.5 rounded-lg border border-input bg-card px-3 text-sm text-muted-foreground focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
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
                  onClick={openFactoryHome}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#2f6df6] px-4 text-sm font-medium text-white shadow-[0_4px_12px_rgba(47,109,246,0.24)] hover:bg-[#245ee4]"
                >
                  <Plus size={15} />
                  新建项目
                </button>
              </div>
            </div>

            {projectsQuery.isPending ? <ProjectGridLoading /> : null}
            {projectsQuery.isError ? (
              <div className="rounded-[12px] border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                项目列表加载失败。
              </div>
            ) : null}
            {!projectsQuery.isPending && !projectsQuery.isError && visibleProjects.length === 0 ? (
              <EmptyProjects onCreate={openFactoryHome} />
            ) : null}
            {visibleProjects.length > 0 ? (
              <div className="factory-project-grid grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                {visibleProjects.map((project) => (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    tasks={tasksByProjectId.get(project.id)}
                    currentUserId={currentUserId}
                    menuOpen={openMenuProjectId === project.id}
                    onOpen={() => openProjectHome(project.id)}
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
                    onPinToggle={() => {
                      setOpenMenuProjectId(null)
                      pinMutation.mutate({
                        id: project.id,
                        isPinned: !project.is_favorite,
                      })
                    }}
                    onDelete={() => startDeleteProject(project)}
                  />
                ))}
              </div>
            ) : null}
          </section>
          ) : null}
          </SoftwareFactoryLayout>
        </main>
      </div>

      {createOpen ? (
        <CreateProjectDialog
          projectRequirement={projectRequirement}
          assignableUsers={assignableUsersQuery.data ?? []}
          currentUserId={currentUserId}
          memberUserIds={memberUserIds}
          onMembersChange={setMemberUserIds}
          uploadedFiles={uploadedFiles}
          uploadError={uploadError}
          submitError={submitError}
          isDragOver={isDragOver}
          isAwaitingUploadSelection={isAwaitingUploadSelection}
          isParsingUpload={isParsingUpload}
          isPending={createMutation.isPending}
          fileInputRef={fileInputRef}
          folderInputRef={folderInputRef}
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
          isPending={importMutation.isPending}
          onClose={() => { setImportDialogOpen(false); setImportZipFile(null) }}
          onSubmit={() => importMutation.mutate()}
        />
      ) : null}

      {importOpen ? (
        <ImportProjectDialog
          onClose={() => setImportOpen(false)}
          onImported={async (projectId) => {
            setImportOpen(false)
            await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
            navigate(factoryProjectPath(projectId))
          }}
        />
      ) : null}
    </div>
  )
}



function SoftwareFactoryTemplateCenter({
  templates,
  selectedTemplate,
  templatesLoading,
  templatesError,
  projects,
  projectsLoading,
  drafts,
  draftsLoading,
  onOpenDraft,
  onSaveDraft,
  onDeleteDraft,
  tasksByProjectId,
  onOpenProject,
  onOpenProjects,
  onSelectTemplate,
  onOpenTemplateDetail,
  draftRequirement,
  onDraftRequirementChange,
  onPromptChip,
}: {
  templates: FactoryTemplate[]
  selectedTemplate?: FactoryTemplate
  templatesLoading: boolean
  templatesError: boolean
  projects: AppDevProject[]
  projectsLoading: boolean
  drafts: AppDevDraft[]
  draftsLoading: boolean
  onOpenDraft: (sessionId: string) => void
  onSaveDraft: (sessionId: string) => void
  onDeleteDraft: (sessionId: string) => void | Promise<void>
  tasksByProjectId: Map<number, AppDevTask[]>
  onOpenProject: (projectId: number) => void
  onOpenProjects: () => void
  onSelectTemplate: (id: string) => void
  onOpenTemplateDetail: (template: FactoryTemplate) => void
  draftRequirement: string
  onDraftRequirementChange: (value: string) => void
  onPromptChip: (text: string) => void
}) {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [composerAttachments, setComposerAttachments] = useState<ComposerAttachment[]>([])
  const [workspaceImportMode, setWorkspaceImportMode] = useState<WorkspaceImportMode | null>(null)
  const preparedTargetRef = useRef<{
    sessionId: string
  } | null>(null)
  // 置顶的项目排在最前，其余按最近更新排。
  const recentProjects = [...projects].sort((a, b) => {
    if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
    return Date.parse(b.updated_at || b.created_at) - Date.parse(a.updated_at || a.created_at)
  })

  const ensureFactorySession = useCallback(
    async (
      _draftText: string,
      options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
    ) => {
      if (preparedTargetRef.current) return preparedTargetRef.current.sessionId
      const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
        intent: "",
        solution_id: APP_DEV_SOLUTION_ID,
        biz_role_id: "default",
        model: options?.model || undefined,
        enable_thinking: options?.thinkingOverride,
      })
      const now = new Date().toISOString()
      useSessionStore.getState().registerCreatedSession(
        {
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: APP_DEV_SOLUTION_ID,
          biz_role_id: "default",
          is_persistent: true,
        },
        "executing",
      )
      useSessionStore.getState().setMode(sessionId, "executing")
      preparedTargetRef.current = { sessionId }
      return sessionId
    },
    [],
  )

  const handleComposerSend = useCallback(
    async (message: MessageContent, options?: ChatSendOptions) => {
      const plainText = typeof message === "string"
        ? message
        : message
            .flatMap((part) => part.type === "text" ? [part.text] : [])
            .join("\n")
      try {
        const sessionId = options?.targetSessionId ?? await ensureFactorySession(plainText, options)
        const target = preparedTargetRef.current
        if (!target || target.sessionId !== sessionId) {
          throw new Error("会话准备失败")
        }
        const accepted = await getSocket().send(sessionId, message, "executing", undefined, {
          model: options?.model || undefined,
          thinkingOverride: options?.thinkingOverride,
          reasoningLevel: options?.reasoningLevel,
        })
        if (!accepted) return false
        navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${sessionId}`)
        return true
      } catch (error) {
        preparedTargetRef.current = null
        throw error instanceof Error ? error : new Error("创建项目对话失败")
      }
    },
    [ensureFactorySession, navigate],
  )

  const ensureFactoryUploadSession = useCallback(
    async (
      draftText: string,
      options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
    ) => {
      const sessionId = await ensureFactorySession(draftText, options)
      return sessionId
    },
    [ensureFactorySession],
  )

  const stopFactorySend = async () => {
    const sessionId = preparedTargetRef.current?.sessionId
    if (sessionId) {
      await getSocket().stop(sessionId)
    }
  }

  return (
    <section
      id="factory-hero-section"
      className="factory-home-section mx-auto max-w-[1280px] scroll-mt-4 px-3 pb-12 pt-16 sm:px-4 sm:pb-[90px] sm:pt-[72px]"
    >
      <div className="text-center">
          <div className="mx-auto inline-flex items-center gap-2 rounded-full bg-[#eaf1ff] px-3 py-1 text-[11px] font-semibold text-[#2f6df6] dark:bg-[#16233d] dark:text-[#7da2ff] sm:text-xs">
            <span className="h-1.5 w-1.5 rounded-full bg-[#2f6df6]" />
            由智能体驱动 · 描述即生成
          </div>
          <h1 className="mt-4 text-[30px] font-semibold leading-[1.15] tracking-[-0.02em] text-foreground sm:mt-5 sm:text-[40px]">
            你想搭建什么？
          </h1>
          <p className="mx-auto mt-3 max-w-[320px] text-sm leading-6 text-muted-foreground sm:mt-4 sm:max-w-none sm:text-base">
            用一句话描述目标，也可以从现有文件夹或 Git 地址继续开发。
          </p>
        </div>

        <div className="mx-auto mt-6 max-w-[760px] rounded-[18px] text-left shadow-[0_1px_2px_rgba(20,22,30,0.04),0_8px_24px_rgba(20,22,30,0.06)] sm:mt-8 sm:rounded-[22px]">
          <ChatInput
            onSend={handleComposerSend}
            onStop={stopFactorySend}
            isStreaming={false}
            mode="executing"
            ensureSession={ensureFactoryUploadSession}
            externalDraft={{ value: draftRequirement, setValue: onDraftRequirementChange }}
            externalAttachments={{ value: composerAttachments, setValue: setComposerAttachments }}
            maxWidthClassName="max-w-none"
            className="bg-transparent! p-0!"
            innerClassName="w-full"
            inputLabel="描述你想要的软件"
            placeholderText="输入 / 调用技能，输入 @ 引用文件…"
          />
        </div>

        <div className="mx-auto mt-4 flex max-w-[760px] flex-wrap justify-center gap-2 sm:mt-5 sm:gap-2.5">
          <button
            type="button"
            onClick={() => {
              trackEvent("factory_work_started", { source: "folder" })
              setWorkspaceImportMode("cloud")
            }}
            className="inline-flex h-9 items-center gap-2 rounded-xl border border-[#2f6df6]/25 bg-[#eaf1ff] px-3 text-[13px] font-semibold text-[#2f6df6] transition hover:-translate-y-0.5 hover:shadow-md dark:bg-[#16233d] dark:text-[#7da2ff] sm:px-4 sm:text-sm"
          >
            <FolderOpen size={15} />
            从文件夹创建
          </button>
          <button
            type="button"
            onClick={() => {
              trackEvent("factory_work_started", { source: "git" })
              setWorkspaceImportMode("git")
            }}
            className="inline-flex h-9 items-center gap-2 rounded-xl border border-[#2f6df6]/25 bg-[#eaf1ff] px-3 text-[13px] font-semibold text-[#2f6df6] transition hover:-translate-y-0.5 hover:shadow-md dark:bg-[#16233d] dark:text-[#7da2ff] sm:px-4 sm:text-sm"
          >
            <GitBranch size={15} />
            从 Git 地址创建
          </button>
          {TEMPLATE_PROMPT_CHIPS.map((chip, index) => {
            const SceneIcon = [CalendarClock, CheckCircle2, ArrowUpRight][index % 3] ?? ArrowUpRight
            return (
              <button
                key={chip}
                type="button"
                onClick={() => onPromptChip(chip)}
                className="inline-flex h-9 items-center gap-2 rounded-xl border border-border bg-card px-3 text-[13px] font-medium text-muted-foreground shadow-sm transition hover:-translate-y-0.5 hover:border-[#2f6df6]/30 hover:text-[#2f6df6] hover:shadow-md sm:pr-4 sm:text-sm"
              >
                <span className="grid h-6 w-6 place-items-center rounded-md bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d] dark:text-[#7da2ff]">
                  <SceneIcon size={14} />
                </span>
                {chip}
              </button>
            )
          })}
        </div>

        {workspaceImportMode ? (
          <WorkspaceImportDialog
            initialMode={workspaceImportMode}
            compact={isMobile}
            onClose={() => setWorkspaceImportMode(null)}
            onImported={async (project) => {
              setWorkspaceImportMode(null)
              await queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
              navigate(`/p/${project.id}/chat/${project.initialization_session_id}`)
            }}
          />
        ) : null}

        {draftsLoading ? (
          <FactoryDraftsLoading />
        ) : drafts.length > 0 ? (
          <div className="mt-14">
            <div className="mb-4">
              <h2 className="text-[19px] font-medium tracking-tight text-foreground">继续草稿</h2>
              <p className="mt-1 text-sm text-muted-foreground">尚未长期保存的工作会保留在这里。</p>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {drafts.slice(0, 6).map((draft) => (
                <div key={draft.id} className="rounded-xl border border-border bg-card p-4 shadow-sm">
                  <button type="button" className="block w-full text-left" onClick={() => onOpenDraft(draft.id)}>
                    <span className="block truncate text-sm font-medium text-foreground">{draft.title}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">{formatRelativeTime(draft.createdAt)}</span>
                  </button>
                  <div className="mt-4 flex gap-2">
                    <button type="button" className="rounded-lg bg-[#2f6df6] px-3 py-1.5 text-xs font-medium text-white" onClick={() => onOpenDraft(draft.id)}>继续</button>
                    <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium" onClick={() => onSaveDraft(draft.id)}>保存为项目</button>
                    <button type="button" className="ml-auto rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-red-50 hover:text-red-600" onClick={() => void onDeleteDraft(draft.id)}>删除</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="factory-home-block mt-12">
          <div className="mb-4 flex items-end justify-between gap-4">
            <div>
              <h2 className="text-[19px] font-medium tracking-tight text-foreground">最近项目</h2>
              <p className="mt-1 text-sm text-muted-foreground">继续上次的工作</p>
            </div>
            <button
              type="button"
              onClick={onOpenProjects}
              className="text-sm font-medium text-[#2f6df6] hover:text-[#245ee4]"
            >
              查看全部
            </button>
          </div>
          {projectsLoading ? (
            <FactoryRecentProjectsLoading />
          ) : recentProjects.length > 0 ? (
            <div className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-2">
              {recentProjects.map((project) => {
                const openTaskCount = tasksByProjectId.get(project.id)?.filter(
                  (task) => !["done", "archive"].includes(task.status),
                ).length ?? 0
                return (
                  <button
                    key={project.id}
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="factory-recent-card group min-h-[132px] w-[292px] shrink-0 snap-start rounded-xl border border-border bg-card p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-[#2f6df6]/30 hover:shadow-md"
                  >
                    <span className="flex items-start justify-between gap-3">
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                        <Folder size={18} />
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatRelativeTime(project.updated_at || project.created_at)}
                      </span>
                    </span>
                    <span className="mt-3 block truncate text-sm font-medium text-foreground">{project.name}</span>
                    <span className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>{openTaskCount > 0 ? `${openTaskCount} 项正在进行` : "最近更新"}</span>
                      <ChevronRight size={14} className="transition-transform group-hover:translate-x-0.5" />
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-border bg-card/60 px-4 py-8 text-center text-sm text-muted-foreground">
              还没有项目，从上方描述你的需求开始创建
            </div>
          )}
        </div>

        <div id="factory-templates-section" className="factory-home-block mt-12 scroll-mt-4">
          <div className="mb-5 flex items-end justify-between gap-4">
            <div>
              <h2 className="text-[19px] font-medium tracking-tight text-foreground">从模板开始</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                挑一个改一改，让智能体帮你补齐剩下的。
              </p>
            </div>
            {templatesLoading ? (
              <span
                role="status"
                aria-label="正在加载模板数量"
                className="h-4 w-16 rounded bg-muted animate-pulse"
              />
            ) : (
              <span className="text-sm font-medium text-muted-foreground">{templates.length} 个模板</span>
            )}
          </div>
          {templatesLoading ? (
            <FactoryTemplatesLoading />
          ) : templatesError ? (
            <div className="flex min-h-36 items-center justify-center rounded-2xl border border-border bg-card px-6 text-center text-sm text-muted-foreground">
              模板中心暂时不可用，请稍后重试。
            </div>
          ) : templates.length === 0 ? (
            <div className="flex min-h-36 items-center justify-center rounded-2xl border border-border bg-card px-6 text-center text-sm text-muted-foreground">
              模板中心暂时没有可用模板。
            </div>
          ) : (
          <div className="grid grid-cols-1 gap-[18px] md:grid-cols-2 lg:grid-cols-3">
            {templates.map((template) => {
              const selected = template.id === selectedTemplate?.id
              const meta = [difficultyLabel(template.difficulty), formatMinutes(template.estimatedMinutes)]
                .filter(Boolean)
                .join(" · ")
              const chips = [...template.fitItems.slice(0, 2), ...template.tags.slice(0, 1)].slice(0, 3)
              return (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => {
                    onSelectTemplate(template.id)
                    onOpenTemplateDetail(template)
                  }}
                  className={`factory-template-card block overflow-hidden rounded-[14px] border bg-card text-left shadow-sm transition-all hover:-translate-y-[3px] hover:border-input hover:shadow-lg ${
                    selected ? "border-[#2f6df6]/40" : "border-border"
                  }`}
                >
                  <TemplateIllustration template={template} />
                  <div className="border-t border-border p-4">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <h3 className="min-w-0 flex-1 truncate font-semibold text-foreground">{template.title}</h3>
                      <span className="shrink-0 rounded-full bg-[#eaf1ff] px-2 py-0.5 text-xs font-semibold text-[#2f6df6] dark:bg-[#16233d]">
                        {template.catLabel}
                      </span>
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm leading-6 text-muted-foreground">
                      {template.tagline}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {chips.map((chip) => (
                        <span
                          key={chip}
                          className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                        >
                          {chip}
                        </span>
                      ))}
                    </div>
                    <div className="mt-4 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                      <span className="min-w-0 flex-1 truncate">
                        {compactText([template.stack, meta], "模板")}
                        {meta ? ` · ${meta}` : ""}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-[#2f6df6]">
                        查看详情 <ChevronRight size={13} />
                      </span>
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
          )}
        </div>

    </section>
  )
}

export function FactoryDraftsLoading() {
  return (
    <div aria-label="正在加载草稿" aria-busy="true" className="mt-14 animate-pulse">
      <div className="mb-4 space-y-2" aria-hidden="true">
        <div className="h-5 w-20 rounded bg-muted" />
        <div className="h-3.5 w-48 rounded bg-muted/70" />
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
        {Array.from({ length: 3 }).map((_, index) => (
          <div key={index} className="h-[112px] rounded-xl border border-border bg-card p-4 shadow-sm">
            <div className={`h-3.5 rounded bg-muted ${index === 1 ? "w-2/3" : "w-4/5"}`} />
            <div className="mt-2 h-3 w-20 rounded bg-muted/70" />
            <div className="mt-5 h-7 w-28 rounded-lg bg-muted" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function FactoryRecentProjectsLoading() {
  return (
    <div
      aria-label="正在加载最近项目"
      aria-busy="true"
      className="-mx-1 flex gap-3 overflow-hidden px-1 pb-2 animate-pulse"
    >
      {Array.from({ length: 3 }).map((_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="min-h-[132px] w-[292px] shrink-0 rounded-xl border border-border bg-card p-4 shadow-sm"
        >
          <div className="flex items-start justify-between">
            <div className="h-9 w-9 rounded-lg bg-muted" />
            <div className="h-3 w-14 rounded bg-muted/70" />
          </div>
          <div className={`mt-3 h-3.5 rounded bg-muted ${index === 1 ? "w-2/3" : "w-4/5"}`} />
          <div className="mt-2 h-3 w-24 rounded bg-muted/70" />
        </div>
      ))}
    </div>
  )
}

export function FactoryTemplatesLoading() {
  return (
    <div
      aria-label="正在加载模板中心"
      aria-busy="true"
      className="grid grid-cols-1 gap-[18px] animate-pulse md:grid-cols-2 lg:grid-cols-3"
    >
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="overflow-hidden rounded-[14px] border border-border bg-card shadow-sm">
          <div className="aspect-[16/9] bg-muted" />
          <div className="border-t border-border p-4">
            <div className="flex items-center justify-between gap-3">
              <div className={`h-4 rounded bg-muted ${index % 2 === 0 ? "w-28" : "w-36"}`} />
              <div className="h-5 w-12 rounded-full bg-muted/70" />
            </div>
            <div className="mt-3 h-3.5 rounded bg-muted/70" />
            <div className="mt-2 h-3.5 w-3/4 rounded bg-muted/70" />
            <div className="mt-4 flex gap-2">
              <div className="h-5 w-16 rounded-full bg-muted" />
              <div className="h-5 w-20 rounded-full bg-muted" />
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

export function FactoryTemplateDetailLoading() {
  return (
    <section
      aria-label="正在加载模板详情"
      aria-busy="true"
      className="min-h-full bg-background px-5 pb-16 pt-8 animate-pulse sm:px-8"
    >
      <div className="mx-auto max-w-[1120px]" aria-hidden="true">
        <div className="h-4 w-24 rounded bg-muted" />
        <div className="mt-8 grid gap-8 lg:grid-cols-[1.4fr_1fr]">
          <div className="aspect-[16/10] rounded-2xl bg-muted" />
          <div className="space-y-4 pt-2">
            <div className="h-6 w-20 rounded-full bg-muted" />
            <div className="h-8 w-4/5 rounded bg-muted" />
            <div className="h-4 rounded bg-muted/70" />
            <div className="h-4 w-3/4 rounded bg-muted/70" />
            <div className="mt-8 h-11 w-full rounded-xl bg-muted" />
          </div>
        </div>
        <div className="mt-10 grid gap-5 md:grid-cols-2">
          <div className="h-40 rounded-2xl border border-border bg-card" />
          <div className="h-40 rounded-2xl border border-border bg-card" />
        </div>
      </div>
    </section>
  )
}

function SoftwareFactoryTemplateNotFound({
  templateId,
  onBack,
}: {
  templateId: string
  onBack: () => void
}) {
  return (
    <section className="grid min-h-full place-items-center bg-background px-6 py-16">
      <div className="max-w-lg rounded-2xl border border-border bg-card p-8 text-center shadow-sm">
        <FileText size={32} className="mx-auto text-muted-foreground" />
        <h1 className="mt-4 text-xl font-bold text-foreground">模板不存在或已下架</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          无法找到模板“{templateId}”。你可以返回模板中心选择其他模板。
        </p>
        <button
          type="button"
          onClick={onBack}
          className="mt-6 inline-flex h-9 items-center rounded-lg bg-[#2f6df6] px-4 text-sm font-semibold text-white hover:bg-[#245ee4]"
        >
          返回模板中心
        </button>
      </div>
    </section>
  )
}

type TemplateMediaItem = {
  kind: "video" | "image"
  key: string
  url: string
  title?: string
  description?: string
  poster?: string
}

function SoftwareFactoryTemplateDetail({
  template,
  onBack,
  onUseTemplate,
}: {
  template: FactoryTemplate
  onBack: () => void
  onUseTemplate: (template: FactoryTemplate) => void
}) {
  const detailQuery = useQuery({
    queryKey: ["app-dev", "template-detail", template.id],
    queryFn: () => appDevTemplatesApi.get(template.id),
    staleTime: 5 * 60 * 1000,
  })
  const detail = detailQuery.data
  const demoVideo = detail?.media.demo_video
  // 演示视频是少数派——绝大多数模板只有封面和截图，所以预览区以图为主，视频只是排在
  // 第一位的一项。全都没有时才显示占位。
  const mediaItems = useMemo<TemplateMediaItem[]>(() => {
    const items: TemplateMediaItem[] = []
    const seen = new Set<string>()
    const toUrl = (path: string) => appDevTemplatesApi.getMediaUrl(template.id, path)
    const pushImage = (path: string | null | undefined, title?: string | null) => {
      if (!path || seen.has(path)) return
      seen.add(path)
      items.push({ kind: "image", key: path, url: toUrl(path), title: title ?? undefined })
    }
    if (demoVideo?.path) {
      items.push({
        kind: "video",
        key: demoVideo.path,
        url: toUrl(demoVideo.path),
        title: demoVideo.title ?? undefined,
        description: demoVideo.description ?? undefined,
        poster: demoVideo.poster ? toUrl(demoVideo.poster) : template.coverUrl,
      })
    }
    pushImage(detail?.media.cover?.path, detail?.media.cover?.alt)
    for (const screenshot of detail?.media.screenshots ?? []) {
      pushImage(screenshot.path, screenshot.title)
    }
    // 详情接口失败时仍能显示列表页那张封面，而不是空白预览区。
    if (items.length === 0 && template.coverUrl) {
      items.push({ kind: "image", key: "summary-cover", url: template.coverUrl })
    }
    return items
  }, [demoVideo, detail, template.coverUrl, template.id])
  const [activeMediaKey, setActiveMediaKey] = useState<string | null>(null)
  const activeMedia = mediaItems.find((item) => item.key === activeMediaKey) ?? mediaItems[0]
  const included = detail?.included.length ? detail.included : template.included
  const usageSteps = detail?.usage_steps.length
    ? detail.usage_steps
    : [
        { step: 1, title: "描述需求", description: "用一句话说清你想要什么，越具体越好。" },
        { step: 2, title: "智能体生成", description: "基于模板骨架，自动补齐页面与逻辑。" },
        { step: 3, title: "微调上线", description: "让智能体继续修改，满意后一键部署。" },
      ]
  const capabilities = detail?.capabilities ?? []
  const agents = detail?.agents ?? []
  const outputs = detail?.outputs ?? []
  const description = detail?.description || template.descBody
  const difficulty = difficultyLabel(detail?.meta.difficulty ?? template.difficulty)
  const estimatedMinutes = formatMinutes(detail?.meta.estimated_minutes ?? template.estimatedMinutes)
  const detailStack = detail?.meta.stack.length ? detail.meta.stack.join(" + ") : template.stack
  const detailFit = detail?.meta.fit.length ? detail.meta.fit.slice(0, 3).join(" / ") : template.fit

  return (
    <section className="mx-auto max-w-[1080px] px-6 pb-[90px] pt-[26px]">
        <button
          type="button"
          onClick={onBack}
          className="mb-[22px] inline-flex h-[34px] items-center gap-1.5 rounded-[9px] border border-border bg-card pl-2 pr-3 text-[13px] font-medium text-muted-foreground hover:border-input hover:text-foreground"
        >
          <ChevronRight size={14} className="rotate-180" />
          返回模板
        </button>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-4">
            <span className="grid h-[52px] w-[52px] shrink-0 place-items-center rounded-[13px] bg-[#eaf1ff] text-[22px] font-extrabold text-[#2f6df6] dark:bg-[#16233d]">
              {template.badge}
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[26px] font-bold tracking-[-0.015em] text-foreground">{detail?.title ?? template.title}</h1>
                <span className="rounded-full bg-[#eaf1ff] px-2.5 py-1 text-xs font-semibold text-[#2f6df6] dark:bg-[#16233d]">
                  {template.catLabel}
                </span>
              </div>
              <p className="mt-1 max-w-[640px] text-[15px] leading-[1.6] text-muted-foreground">{detail?.summary || template.descLead}</p>
            </div>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-stretch gap-6">
          <div className="min-w-[340px] flex-1">
            {activeMedia ? (
              <div className="overflow-hidden rounded-2xl border border-border bg-muted/40 shadow-sm">
                {activeMedia.kind === "video" ? (
                  <video
                    className="aspect-video w-full bg-black object-contain"
                    autoPlay
                    muted
                    playsInline
                    controls
                    preload="metadata"
                    poster={activeMedia.poster}
                    src={activeMedia.url}
                  >
                    <track kind="captions" />
                  </video>
                ) : (
                  <img
                    src={activeMedia.url}
                    alt={activeMedia.title ?? `${template.title}预览图`}
                    className="aspect-video w-full bg-muted/40 object-contain"
                  />
                )}
                {activeMedia.title || activeMedia.description ? (
                  <div className="border-t border-border bg-card px-4 py-3">
                    {activeMedia.title ? <p className="text-sm font-semibold text-foreground">{activeMedia.title}</p> : null}
                    {activeMedia.description ? (
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">{activeMedia.description}</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-3.5 overflow-hidden rounded-2xl border-[1.5px] border-dashed border-[#c8ceda] bg-[repeating-linear-gradient(135deg,#f1f2f5,#f1f2f5_11px,transparent_11px,transparent_22px),#ffffff] shadow-sm dark:border-[#343946] dark:bg-[repeating-linear-gradient(135deg,#1c1e24,#1c1e24_11px,transparent_11px,transparent_22px),#141519]">
                <span className="grid h-[58px] w-[58px] place-items-center rounded-full border border-border bg-card text-[#2f6df6] shadow-sm">
                  <ImageIcon size={22} />
                </span>
                <div className="text-center">
                  <p className="font-mono text-[13px] font-semibold tracking-[0.04em] text-muted-foreground">{detailQuery.isLoading ? "正在加载预览素材" : "暂无预览图"}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{detailQuery.isLoading ? "请稍候" : "该模板还没有上传截图"}</p>
                </div>
              </div>
            )}
            {mediaItems.length > 1 ? (
              <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4">
                {mediaItems.map((item) => {
                  const selected = item.key === activeMedia?.key
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setActiveMediaKey(item.key)}
                      title={item.title}
                      aria-current={selected}
                      className={`overflow-hidden rounded-xl border bg-card text-left shadow-sm ${selected ? "border-[#2f6df6] ring-1 ring-[#2f6df6]" : "border-border hover:border-input"}`}
                    >
                      {item.kind === "video" ? (
                        <span className="grid h-16 w-full place-items-center bg-black text-white">
                          <Play size={18} />
                        </span>
                      ) : (
                        <img
                          src={item.url}
                          alt={item.title ?? `${template.title}截图`}
                          loading="lazy"
                          className="h-16 w-full object-cover object-top"
                        />
                      )}
                      {item.title ? (
                        <span className="block truncate px-2 py-1.5 text-center text-[11px] font-medium text-muted-foreground">
                          {item.title}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>

          <aside className="w-full shrink-0 lg:w-[300px]">
            <div className="flex h-full flex-col rounded-2xl border border-border bg-card p-5 shadow-sm">
              <button
                type="button"
                onClick={() => onUseTemplate(template)}
                className="inline-flex h-11 w-full items-center justify-center rounded-[11px] bg-[#2f6df6] text-[14.5px] font-semibold text-white hover:bg-[#245ee4]"
              >
                用此模板创建
              </button>
              <div className="mt-[18px] space-y-3 border-t border-border pt-[18px] text-[13px]">
                <TemplateInfoRow label="类型" value={detail?.category.label ?? template.catLabel} />
                <TemplateInfoRow label="技术栈" value={detailStack} />
                <TemplateInfoRow label="适合" value={detailFit} />
                {difficulty ? <TemplateInfoRow label="难度" value={difficulty} /> : null}
                {estimatedMinutes ? <TemplateInfoRow label="预计耗时" value={estimatedMinutes} /> : null}
              </div>
            </div>
          </aside>
        </div>

        <div className="mt-[34px] flex flex-wrap items-start gap-10">
          <div className="min-w-[320px] flex-1">
            <h2 className="text-[17px] font-bold text-foreground">这个模板能做什么</h2>
            <p className="mt-3 text-[14.5px] leading-[1.8] text-muted-foreground">{description}</p>
            {capabilities.length > 0 ? (
              <div className="mt-4 flex flex-wrap gap-2">
                {capabilities.map((capability) => (
                  <span
                    key={capability}
                    className="rounded-full border border-[#2f6df6]/20 bg-[#eaf1ff] px-2.5 py-1 text-xs font-semibold text-[#2f6df6] dark:bg-[#16233d]"
                  >
                    {capabilityLabel(capability)}
                  </span>
                ))}
              </div>
            ) : null}

            <h2 className="mb-3.5 mt-[30px] text-[17px] font-bold text-foreground">如何使用</h2>
            <div className="flex flex-wrap gap-3">
              {usageSteps.map((step, index) => (
                <div key={`${step.step}-${step.title}`} className="min-w-[180px] flex-1 rounded-xl border border-border bg-card px-4 py-[15px]">
                  <span className="grid h-[26px] w-[26px] place-items-center rounded-lg bg-[#eaf1ff] text-[13px] font-bold text-[#2f6df6] dark:bg-[#16233d]">
                    {step.step || index + 1}
                  </span>
                  <p className="mt-2.5 text-sm font-semibold text-foreground">{step.title}</p>
                  {step.description ? (
                    <p className="mt-1 text-[12.5px] leading-[1.55] text-muted-foreground">{step.description}</p>
                  ) : null}
                </div>
              ))}
            </div>

            {agents.length > 0 ? (
              <>
                <h2 className="mb-3.5 mt-[30px] text-[17px] font-bold text-foreground">预置智能体</h2>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {agents.map((agent) => (
                    <div key={agent.key ?? agent.name} className="rounded-xl border border-border bg-card p-4">
                      <div className="flex items-center gap-2">
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d]">
                          <MessageSquare size={15} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-foreground">{agent.name}</p>
                          {agent.default ? <p className="text-[11px] font-semibold text-emerald-600">默认启用</p> : null}
                        </div>
                      </div>
                      {agent.role ? <p className="mt-3 text-[12.5px] leading-5 text-muted-foreground">{agent.role}</p> : null}
                      {agent.description ? <p className="mt-1 text-[12px] leading-5 text-muted-foreground">{agent.description}</p> : null}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>

          <div className="w-full shrink-0 lg:w-[320px]">
            <h2 className="mb-3.5 text-[17px] font-bold text-foreground">模板包含</h2>
            <div className="rounded-[14px] border border-border bg-card p-1.5 shadow-sm">
              {included.map((item) => (
                <div key={item} className="flex items-center gap-3 rounded-[9px] px-3 py-[11px] text-[13.5px] text-foreground hover:bg-muted">
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d]">
                    <CheckCircle2 size={13} />
                  </span>
                  {item}
                </div>
              ))}
            </div>

            {outputs.length > 0 ? (
              <>
                <h2 className="mb-3.5 mt-[26px] text-[17px] font-bold text-foreground">交付成果</h2>
                <div className="space-y-3">
                  {outputs.map((output) => (
                    <div key={`${output.type ?? "output"}-${output.name}`} className="rounded-xl border border-border bg-card p-4">
                      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                        <FileText size={15} className="text-[#2f6df6]" />
                        {output.name}
                      </div>
                      {output.description ? (
                        <p className="mt-2 text-[12.5px] leading-5 text-muted-foreground">{output.description}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </div>
    </section>
  )
}

function SoftwareFactoryLayout({
  active,
  templates,
  projects,
  drafts,
  projectHistoryItems,
  pinnedProjects,
  onOpenProject,
  onOpenDraft,
  onOpenHistoryItem,
  onOpenHome,
  onOpenProjects,
  onOpenTemplates,
  onCreateConversation,
  onOpenSession,
  onRenameSession,
  onRemoveSession,
  children,
}: {
  active: "home" | "projects" | "templates"
  templates: FactoryTemplate[]
  projects: AppDevProject[]
  drafts: AppDevDraft[]
  projectHistoryItems: Map<number, AppDevProjectHistoryItem[]>
  pinnedProjects: AppDevProject[]
  onOpenProject: (projectId: number) => void
  onOpenDraft: (sessionId: string) => void
  onOpenHistoryItem: (projectId: number, item: AppDevProjectHistoryItem) => void
  onOpenHome: () => void
  onOpenProjects: () => void
  onOpenTemplates: () => void
  onCreateConversation: (projectId: number) => void | Promise<void>
  onOpenSession: (projectId: number, sessionId: string) => void
  onRenameSession: (projectId: number, sessionId: string, title: string) => Promise<void>
  onRemoveSession: (projectId: number, sessionId: string) => Promise<void>
  children: ReactNode
}) {
  const [location] = useLocation()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const recentProjects = projects.slice(0, 2)
  const pinnedCount = pinnedProjects.length
  const [sidebarVisible, setSidebarVisible] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 900px)").matches,
  )
  const [sidebarSearch, setSidebarSearch] = useState("")
  const [mobileSessionLoading, setMobileSessionLoading] = useState(false)
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<number>>(() => new Set())
  const sidebarKeyword = sidebarSearch.trim().toLowerCase()
  const matchedProjects = sidebarKeyword
    ? projects.filter((project) => `${project.name} ${project.description}`.toLowerCase().includes(sidebarKeyword))
    : []
  const matchedTemplates = sidebarKeyword
    ? templates.filter((template) => `${template.title} ${template.tagline}`.toLowerCase().includes(sidebarKeyword))
    : []
  const showLegacySidebar = false

  useEffect(() => {
    if (isMobile && location) setSidebarVisible(false)
  }, [isMobile, location])

  const factorySidebar = (
    <FactoryWorkspaceSidebar
      currentProject={null}
      currentSessions={[]}
      drafts={drafts.map((draft) => ({
        session_id: draft.id,
        session_type: "draft",
        label: draft.title,
        biz_role_id: "default",
        created_at: draft.createdAt,
      }))}
      activeSessionId={null}
      collapsed={false}
      creatingConversation={false}
      onToggle={() => setSidebarVisible((visible) => !visible)}
      onCreateConversation={async (projectId) => {
        await onCreateConversation(projectId)
        if (isMobile) setSidebarVisible(false)
      }}
      onSelectDraft={(sessionId) => {
        if (!isMobile) {
          onOpenDraft(sessionId)
          return
        }
        startMobileFactoryNavigation(
          () => {
            setSidebarVisible(false)
            setMobileSessionLoading(true)
          },
          () => onOpenDraft(sessionId),
        )
      }}
      onSelectSession={(projectId, sessionId) => {
        if (!isMobile) {
          onOpenSession(projectId, sessionId)
          return
        }
        startMobileFactoryNavigation(
          () => {
            setSidebarVisible(false)
            setMobileSessionLoading(true)
          },
          () => onOpenSession(projectId, sessionId),
        )
      }}
      onRenameSession={onRenameSession}
      onRemoveSession={(projectId, sessionId) => void onRemoveSession(projectId, sessionId)}
    />
  )

  return (
    <div className="relative flex h-full min-h-0">
      {isMobile && mobileSessionLoading ? <MobileFactoryNavigationLoading /> : null}
      {isMobile ? (
        <>
          <button
            type="button"
            onClick={() => setSidebarVisible(true)}
            title="展开左侧栏"
            aria-label="展开左侧栏"
            className="absolute left-2 top-2 z-40 grid h-10 w-10 place-items-center rounded-xl border border-border bg-card/95 text-foreground shadow-sm backdrop-blur"
          >
            <PanelLeft size={18} />
          </button>
          <MobileFactoryPanelDrawer
            open={sidebarVisible}
            onOpenChange={setSidebarVisible}
            side="left"
            title="软件工厂"
            showHeader={false}
          >
            {factorySidebar}
          </MobileFactoryPanelDrawer>
        </>
      ) : (
        <FactoryWorkspaceSidebar
          currentProject={null}
          currentSessions={[]}
          drafts={drafts.map((draft) => ({
            session_id: draft.id,
            session_type: "draft",
            label: draft.title,
            biz_role_id: "default",
            created_at: draft.createdAt,
          }))}
          activeSessionId={null}
          collapsed={!sidebarVisible}
          creatingConversation={false}
          onToggle={() => setSidebarVisible((visible) => !visible)}
          onCreateConversation={onCreateConversation}
          onSelectDraft={onOpenDraft}
          onSelectSession={onOpenSession}
          onRenameSession={onRenameSession}
          onRemoveSession={(projectId, sessionId) => void onRemoveSession(projectId, sessionId)}
        />
      )}
      {showLegacySidebar && sidebarVisible ? (
      <aside className="hidden h-full w-[264px] shrink-0 overflow-hidden border-r border-border bg-card px-3 py-4 lg:flex lg:flex-col">
        <div className="relative">
          <label className="flex h-9 items-center gap-2 rounded-lg border border-input bg-muted/60 px-3 text-xs text-muted-foreground focus-within:border-[#2f6df6]">
            <Search size={14} />
            <input
              value={sidebarSearch}
              onChange={(event) => setSidebarSearch(event.target.value)}
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              placeholder="搜索项目、会话、模板..."
            />
            {sidebarKeyword ? (
              <button
                type="button"
                onClick={() => setSidebarSearch("")}
                className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full bg-border text-muted-foreground hover:text-foreground"
                title="清空搜索"
              >
                <X size={10} />
              </button>
            ) : null}
          </label>
          {sidebarKeyword ? (
            <div className="absolute left-0 right-0 top-10 z-20 max-h-[380px] overflow-y-auto rounded-xl border border-border bg-card p-1.5 shadow-lg">
              {matchedProjects.length === 0 && matchedTemplates.length === 0 ? (
                <p className="px-3 py-5 text-center text-[13px] text-muted-foreground">没有找到与「{sidebarSearch}」相关的结果</p>
              ) : null}
              {matchedProjects.length > 0 ? (
                <SearchResultGroupHeader icon="▣" label="项目" count={matchedProjects.length} />
              ) : null}
              {matchedProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => {
                    setSidebarSearch("")
                    onOpenProject(project.id)
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-muted"
                >
                  <span className="grid h-[22px] w-[22px] shrink-0 place-items-center text-muted-foreground">
                    <Folder size={15} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{project.name}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">项目</span>
                </button>
              ))}
              {matchedTemplates.length > 0 ? (
                <SearchResultGroupHeader icon="◈" label="模板" count={matchedTemplates.length} />
              ) : null}
              {matchedTemplates.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => {
                    setSidebarSearch("")
                    onOpenTemplates()
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-muted"
                >
                  <span className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-md bg-[#2f6df6] text-[10px] font-bold text-white">
                    {template.badge}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{template.title}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">模板</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <nav className="mt-3 space-y-1 text-sm">
          <FactoryNavItem active={active === "home"} icon={<Home size={15} />} label="首页" onClick={onOpenHome} />
          <FactoryNavItem active={active === "projects"} icon={<FolderOpen size={15} />} label="项目" onClick={onOpenProjects} />
          <FactoryNavItem active={active === "templates"} icon={<FileText size={15} />} label="模板" onClick={onOpenTemplates} />
        </nav>
        <div className="my-4 border-t border-border" />
        <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-3 pt-1">
          <div className="flex items-center gap-1.5 rounded-lg px-2 py-[7px] text-[11.5px] font-semibold tracking-[0.04em] text-muted-foreground">
            <ChevronRight size={11} />
            置顶
            <span className="ml-auto text-[11px]">{pinnedCount}</span>
          </div>
          {pinnedCount > 0 ? (
            <div className="ml-4 border-l border-border pl-3">
              {pinnedProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => onOpenProject(project.id)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-foreground hover:bg-muted"
                >
                  <Pin size={13} className="fill-current text-[#2f6df6]" />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="mt-4 flex items-center justify-between px-2 pb-1.5 pt-2">
            <span className="text-[11.5px] font-semibold tracking-[0.04em] text-muted-foreground">最近项目</span>
          </div>
          <div className="space-y-1">
            {recentProjects.length > 0 ? recentProjects.map((project) => {
              const allSessions = projectHistoryItems.get(project.id) ?? []
              const isExpanded = expandedProjectIds.has(project.id)
              const visibleSessions = isExpanded ? allSessions : allSessions.slice(0, 5)
              const hiddenSessionCount = Math.max(0, allSessions.length - visibleSessions.length)
              return (
                <div key={project.id} className="mb-1">
                  <button
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left hover:bg-muted"
                  >
                    <ChevronRight
                      size={11}
                      className={`text-muted-foreground transition-transform ${isExpanded ? "rotate-90" : ""}`}
                    />
                    <span className="grid h-5 w-5 shrink-0 place-items-center text-muted-foreground">
                      {isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{project.name}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {formatRelativeTime(project.updated_at || project.created_at)}
                    </span>
                  </button>
                  <div className="ml-[25px] border-l border-border pl-3">
                    {visibleSessions.length > 0 ? (
                      <div className="space-y-0.5">
                        {visibleSessions.map((session) => (
                          <button
                            key={session.id}
                            type="button"
                            onClick={() => onOpenHistoryItem(project.id, session)}
                            className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            title={session.summary}
                          >
                            <MessageSquare size={11} className="shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{session.summary}</span>
                            <span className="shrink-0 text-[11px]">{formatRelativeTime(session.created_at) || "刚刚"}</span>
                          </button>
                        ))}
                        {allSessions.length > 5 ? (
                          <button
                            type="button"
                            onClick={() => {
                              setExpandedProjectIds((current) => {
                                const next = new Set(current)
                                if (next.has(project.id)) {
                                  next.delete(project.id)
                                } else {
                                  next.add(project.id)
                                }
                                return next
                              })
                            }}
                            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] font-medium text-[#2f6df6] hover:bg-[#eaf1ff] dark:hover:bg-[#16233d]"
                          >
                            <ChevronRight
                              size={11}
                              className={isExpanded ? "-rotate-90 transition-transform" : "rotate-90 transition-transform"}
                            />
                            {isExpanded ? "收起" : `展开 ${hiddenSessionCount} 条`}
                          </button>
                        ) : null}
                      </div>
                    ) : (
                      <p className="px-1.5 py-1 text-xs leading-5 text-muted-foreground">
                        <CalendarClock size={11} className="mr-1 inline" />暂无最近对话
                      </p>
                    )}
                  </div>
                </div>
              )
            }) : (
              <p className="rounded-lg bg-muted/60 px-3 py-3 text-xs leading-5 text-muted-foreground">暂无最近项目</p>
            )}
          </div>
        </div>
      </aside>
      ) : null}
      <div className="min-w-0 flex-1 overflow-y-auto">{children}</div>
      <button
        type="button"
        onClick={() => setSidebarVisible((visible) => !visible)}
        title="隐藏 / 显示侧边栏"
        className="hidden"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="2" />
          <path d="M9 4v16" stroke="currentColor" strokeWidth="2" />
        </svg>
      </button>
    </div>
  )
}

function SearchResultGroupHeader({ icon, label, count }: { icon: string; label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-[11px] font-semibold tracking-[0.04em] text-muted-foreground">
      <span>{icon}</span>
      <span>{label}</span>
      <span className="ml-auto font-normal">{count}</span>
    </div>
  )
}

function FactoryNavItem({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean
  icon: ReactNode
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-9 w-full items-center gap-2 rounded-lg px-3 text-left font-medium ${active ? "bg-[#eaf1ff] text-[#2f6df6] dark:bg-[#16233d]" : "text-foreground hover:bg-muted"}`}
    >
      {icon}
      {label}
    </button>
  )
}

function TemplateInfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-semibold text-foreground">{value}</span>
    </div>
  )
}

type TemplatePreviewKind = "agent" | "dashboard" | "admin" | "schedule" | "report" | "blank" | "fullstack"

function templatePreviewKind(template: FactoryTemplate): TemplatePreviewKind {
  const haystack = `${template.id} ${template.title} ${template.catLabel} ${template.categoryId ?? ""} ${template.tags.join(" ")}`.toLowerCase()
  if (haystack.includes("排班") || haystack.includes("schedule")) return "schedule"
  if (haystack.includes("看板") || haystack.includes("dashboard") || haystack.includes("chart")) return "dashboard"
  if (haystack.includes("后台") || haystack.includes("admin")) return "admin"
  if (haystack.includes("报告") || haystack.includes("report")) return "report"
  if (haystack.includes("空白") || haystack.includes("blank") || haystack.includes("custom")) return "blank"
  if (haystack.includes("智能体") || haystack.includes("agent")) return "agent"
  return "fullstack"
}

function TemplateIllustration({ template }: { template: FactoryTemplate }) {
  const kind = templatePreviewKind(template)
  const accent = template.badgeColor || "#2f6df6"
  return (
    <div className="factory-template-illustration relative flex h-[158px] items-center justify-center overflow-hidden border-b border-border bg-muted/70">
      {template.coverUrl ? (
        // 截图顶部（应用名、导航、首屏）信息量最大，底部多是空白表格行——从顶部对齐裁剪。
        <img src={template.coverUrl} alt={`${template.title}封面`} className="absolute inset-0 h-full w-full object-cover object-top" />
      ) : null}
      <div className="absolute inset-0 bg-gradient-to-br from-white/35 via-transparent to-black/10 dark:from-black/10 dark:to-black/30" />
      {template.coverUrl ? null : <TemplatePreview kind={kind} accent={accent} />}
    </div>
  )
}

function TemplatePreview({ kind, accent }: { kind: TemplatePreviewKind; accent: string }) {
  if (kind === "agent") {
    return (
      <div className="relative z-10 flex w-[82%] flex-col gap-2">
        <div className="max-w-[70%] self-start rounded-[10px_10px_10px_3px] border border-border bg-card px-2.5 py-2 shadow-sm">
          <div className="h-[5px] w-[70px] rounded-full bg-border" />
        </div>
        <div className="max-w-[60%] self-end rounded-[10px_10px_3px_10px] px-2.5 py-2" style={{ backgroundColor: accent }}>
          <div className="h-[5px] w-[52px] rounded-full bg-white/85" />
        </div>
        <div className="inline-flex w-[104px] items-center gap-1.5 rounded-[7px] border border-border bg-card px-2 py-1 shadow-sm">
          <span className="h-[5px] w-[5px] rounded-full bg-emerald-600" />
          <span className="h-[5px] flex-1 rounded-full bg-emerald-500/35" />
        </div>
      </div>
    )
  }

  if (kind === "dashboard") {
    return (
      <div className="relative z-10 w-[82%] overflow-hidden rounded-lg border border-border bg-card p-3 shadow-sm">
        <div className="mb-3 grid grid-cols-3 gap-2">
          {[0, 1, 2].map((item, index) => (
            <div key={item} className="rounded-md bg-muted/70 p-2">
              <div className="mb-1 h-1.5 w-8 rounded-full bg-border" />
              <div className="h-2 rounded-full" style={{ width: `${42 + index * 12}%`, backgroundColor: accent }} />
            </div>
          ))}
        </div>
        <div className="flex h-12 items-end gap-1.5 rounded-md bg-muted/50 px-2 pb-2">
          {[24, 38, 30, 54, 46, 68, 58].map((height, index) => (
            <span key={index} className="flex-1 rounded-t" style={{ height, backgroundColor: index % 2 ? `${accent}99` : accent }} />
          ))}
        </div>
      </div>
    )
  }

  if (kind === "admin") {
    return (
      <div className="relative z-10 grid w-[82%] grid-cols-[54px_1fr] overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <div className="space-y-2 border-r border-border bg-muted/70 p-3">
          {[0, 1, 2, 3].map((item) => (
            <div key={item} className="h-2 rounded-full" style={{ backgroundColor: item === 0 ? accent : "hsl(var(--border))" }} />
          ))}
        </div>
        <div className="p-3">
          <div className="mb-2 flex gap-2">
            <div className="h-6 flex-1 rounded-md bg-muted" />
            <div className="h-6 w-12 rounded-md" style={{ backgroundColor: accent }} />
          </div>
          {[0, 1, 2].map((row) => (
            <div key={row} className="mb-1.5 grid grid-cols-[1fr_42px_34px] gap-2">
              <span className="h-2.5 rounded-full bg-muted" />
              <span className="h-2.5 rounded-full bg-muted" />
              <span className="h-2.5 rounded-full" style={{ backgroundColor: row === 1 ? `${accent}80` : "hsl(var(--muted))" }} />
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (kind === "schedule") {
    return (
      <div className="relative z-10 w-[84%] overflow-hidden rounded-lg border border-border bg-card p-3 shadow-sm">
        <div className="mb-2 flex items-center justify-between">
          <div className="h-2 w-24 rounded-full bg-border" />
          <div className="h-5 w-14 rounded-md" style={{ backgroundColor: `${accent}22`, border: `1px solid ${accent}55` }} />
        </div>
        <div className="grid grid-cols-5 gap-1.5">
          {Array.from({ length: 15 }).map((_, index) => (
            <span
              key={index}
              className="h-5 rounded-md border border-border"
              style={{ backgroundColor: index % 4 === 0 ? `${accent}30` : index % 3 === 0 ? `${accent}18` : "hsl(var(--muted))" }}
            />
          ))}
        </div>
        <div className="mt-2 inline-flex w-[104px] items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-1 text-emerald-600">
          <CheckCircle2 size={10} />
          <span className="h-1.5 flex-1 rounded-full bg-emerald-500/35" />
        </div>
      </div>
    )
  }

  if (kind === "report") {
    return (
      <div className="relative z-10 flex w-[82%] items-center justify-center gap-3">
        <div className="h-[104px] w-[72px] rounded-lg border border-border bg-card p-3 shadow-sm">
          <div className="mb-3 h-2 w-9 rounded-full" style={{ backgroundColor: accent }} />
          {[42, 34, 48, 28].map((width, index) => (
            <div key={index} className="mb-2 h-1.5 rounded-full bg-muted" style={{ width }} />
          ))}
          <div className="mt-3 h-8 rounded-md bg-muted/70" />
        </div>
        <div className="space-y-2">
          {[0, 1, 2].map((item) => (
            <div key={item} className="rounded-lg border border-border bg-card px-3 py-2 shadow-sm">
              <div className="h-1.5 w-10 rounded-full bg-muted" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (kind === "blank") {
    return (
      <div className="relative z-10 grid h-[108px] w-[82%] place-items-center rounded-xl border border-dashed border-border bg-card/80 shadow-sm">
        <div className="text-center">
          <div className="mx-auto mb-2 grid h-9 w-9 place-items-center rounded-lg" style={{ backgroundColor: `${accent}1f`, color: accent }}>
            <Plus size={18} />
          </div>
          <div className="mx-auto h-2 w-24 rounded-full bg-muted" />
        </div>
      </div>
    )
  }

  return (
    <div className="relative z-10 w-[80%] overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      <div className="flex h-7 items-center gap-1.5 px-3">
        <span className="h-2 w-2 rounded-full bg-red-300" />
        <span className="h-2 w-2 rounded-full bg-amber-300" />
        <span className="h-2 w-2 rounded-full bg-emerald-300" />
      </div>
      <div className="grid grid-cols-[48px_1fr] gap-3 border-t border-border p-3">
        <div className="space-y-2">
          <div className="h-2 rounded" style={{ backgroundColor: accent }} />
          <div className="h-2 rounded bg-muted" />
          <div className="h-2 rounded bg-muted" />
        </div>
        <div className="space-y-2">
          <div className="h-3 w-2/3 rounded bg-muted" />
          <div className="h-7 rounded-lg bg-muted/80" />
          <div className="h-7 rounded-lg bg-muted/80" />
          <span className="inline-block h-5 w-14 rounded-md" style={{ backgroundColor: accent }} />
        </div>
      </div>
    </div>
  )
}

function ProjectCard({
  project,
  tasks,
  currentUserId,
  menuOpen,
  onOpen,
  onMenuOpenChange,
  onRename,
  onExportGit,
  onInfo,
  onPinToggle,
  onDelete,
}: {
  project: AppDevProject
  tasks: AppDevTask[] | undefined
  currentUserId?: string
  menuOpen: boolean
  onOpen: () => void
  onMenuOpenChange: (open: boolean) => void
  onRename: () => void
  onExportGit: () => void
  onInfo: () => void
  onPinToggle: () => void
  onDelete: () => void
}) {
  const summary = summarizeTasks(tasks, project)
  const taskCount = tasks?.length ?? 0
  const openTasks = tasks?.filter((task) => !["done", "archive"].includes(task.status)).length ?? 0
  const badgeLabel = summary.label.includes("待评审") ? summary.label : openTasks > 0 ? `${openTasks} 个进行中` : summary.label
  return (
    <article
      className="factory-project-card group relative flex min-h-[180px] flex-col rounded-xl border border-border bg-card p-5 text-left shadow-sm outline-none transition hover:-translate-y-0.5 hover:shadow-md focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15"
    >
      <button type="button" aria-label={`打开${project.name}`} onClick={onOpen} className="absolute inset-0 z-0 rounded-xl" />
      <div className="pointer-events-none relative z-10 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Folder size={18} />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{project.name}</h2>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{projectSlug(project)}</p>
            {project.user_id && project.user_id !== currentUserId ? (
              <span
                className="mt-1 inline-flex items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-muted-foreground"
                title={`项目创建者：${project.owner_display_name ?? project.owner_username ?? project.user_id}`}
              >
                创建者：{project.owner_display_name ?? project.owner_username ?? "他人"}
              </span>
            ) : null}
          </div>
        </div>
        <div className="pointer-events-auto relative flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={project.is_favorite ? `取消置顶${project.name}` : `置顶${project.name}`}
            title={project.is_favorite ? "取消置顶" : "置顶项目"}
            onClick={(event) => {
              event.stopPropagation()
              onPinToggle()
            }}
            className={`grid h-7 w-7 place-items-center rounded-full transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 ${
              project.is_favorite
                ? "bg-[#eaf1ff] text-[#2f6df6] opacity-100 dark:bg-[#16233d] dark:text-[#7da2ff]"
                : "text-muted-foreground opacity-0 hover:bg-accent hover:text-[#2f6df6] hover:opacity-100 group-hover:opacity-100"
            }`}
          >
            <Pin size={15} fill={project.is_favorite ? "currentColor" : "none"} />
          </button>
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
              <DropdownMenuItem onSelect={onExportGit}>
                <Download size={14} />
                导出项目
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onInfo}>
                <Info size={14} />
                信息
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onPinToggle}>
                <Pin size={14} fill={project.is_favorite ? "currentColor" : "none"} />
                {project.is_favorite ? "取消置顶" : "置顶项目"}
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
  projectRequirement,
  assignableUsers,
  currentUserId,
  memberUserIds,
  onMembersChange,
  uploadedFiles,
  uploadError,
  submitError,
  isDragOver,
  isAwaitingUploadSelection,
  isParsingUpload,
  isPending,
  fileInputRef,
  folderInputRef,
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
  projectRequirement: string
  assignableUsers: AssignableUser[]
  currentUserId?: string
  memberUserIds: string[]
  onMembersChange: (next: string[]) => void
  uploadedFiles: File[]
  uploadError: string
  submitError: string
  isDragOver: boolean
  isAwaitingUploadSelection: boolean
  isParsingUpload: boolean
  isPending: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  folderInputRef: React.RefObject<HTMLInputElement | null>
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
            <p className="mt-2 text-[15px] leading-6 text-muted-foreground">填写信息，系统会建立本地 Git 代码源并初始化卡片。</p>
          </div>

          <div className="mt-5 grid gap-4">
            <label className="grid gap-2">
              <span className="text-sm font-medium text-foreground">项目描述</span>
              <textarea
                value={projectRequirement}
                onChange={(event) => onProjectRequirementChange(event.target.value)}
                placeholder=""
                className="min-h-24 resize-none rounded-lg border border-input bg-transparent px-3.5 py-2.5 text-base leading-6 text-foreground outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
              />
            </label>

            <div className="grid gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">协作成员</span>
                <span className="text-sm text-muted-foreground">· 选填，加入的成员都能查看项目</span>
              </div>
              <MemberPicker
                users={assignableUsers}
                value={memberUserIds}
                onChange={onMembersChange}
                currentUserId={currentUserId}
                disabled={isPending}
              />
            </div>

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
                  {formatProjectUploadSize(
                    uploadedFiles.reduce((sum, file) => sum + file.size, 0),
                  )}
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
                          {formatProjectUploadSize(entry.size)}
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
          删除后会移除「{project.name}」的项目记录、会话和看板任务。
          工作目录中的文件会原样保留。
        </p>
        <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 text-sm leading-6 text-emerald-950 dark:border-emerald-900/70 dark:bg-emerald-950/25 dark:text-emerald-100">
          保留工作目录：<span className="font-mono">{project.workspace_path}</span>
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
    <div aria-label="正在加载项目列表" aria-busy="true" className="grid grid-cols-1 gap-4 animate-pulse lg:grid-cols-2 2xl:grid-cols-3">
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

function ProjectInfoDialog({ project, onClose }: { project: AppDevProject; onClose: () => void }) {
  const [exporting, setExporting] = useState(false)
  const [showConversations, setShowConversations] = useState(false)
  const [showBoardSessions, setShowBoardSessions] = useState(false)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", project.id],
    queryFn: () => fetchProjectSessions(project.id),
  })

  const sessions = sessionsQuery.data ?? []
  const boardSessions = sessions.filter((s) => s.session_type === "agent_board_task")
  const otherSessions = sessions.filter((s) => s.session_type !== "agent_board_task")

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
            <InfoRow label="工作目录" value={project.workspace_path} />
            <InfoRow label="状态" value={project.status === "running" ? "运行中" : project.status === "pending" ? "待启动" : "已停止"} />
            <InfoRow label="创建时间" value={new Date(project.created_at).toLocaleString("zh-CN")} />
            <InfoRow label="更新时间" value={new Date(project.updated_at).toLocaleString("zh-CN")} />

            <InfoRow label="项目标识" value={projectSlug(project)} />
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
  children: ReactNode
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
  isPending,
  onClose,
  onSubmit,
}: {
  fileName: string
  isPending: boolean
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
        <p className="mt-5 text-sm text-muted-foreground">项目创建后，智能体会根据内容生成名称。</p>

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
            disabled={isPending}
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
