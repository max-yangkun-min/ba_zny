import {
  apiFetch,
  skillDisplayName,
  type SessionInfo,
  sessionsApi,
  useSessionStore,
} from "@/agent"
import { SceneBrand } from "@/components/layout/SceneBrand"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { SKILL_EDITOR_SCENE } from "@/lib/app-scene"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  Clock3,
  CloudUpload,
  FileText,
  Lightbulb,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import { type ChangeEvent, type DragEvent, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"

interface MaterialCard {
  title: string
  description: string
  tip: string
  heroImage: string
  accentText: string
  accentGlow: string
  imageRing: string
  tipBackground: string
}

interface DevelopingSkillItem {
  id: string
  title: string
  status: SessionInfo["status"]
  createdAt: string
  updatedAt: string
}

const SESSION_STATUS_LABELS: Record<SessionInfo["status"], string> = {
  created: "已创建",
  running: "编辑中",
  completed: "已完成",
  failed: "有异常",
  interrupted: "已暂停",
  waiting_for_input: "等待补充",
}

const MATERIAL_CARDS: MaterialCard[] = [
  {
    title: "业务文档",
    description: "给任务书、表格或业务资料，AI 会提炼目标、输入输出与关键约束。",
    tip: "例如：活动复盘、报价清单、周报模板，都能整理成明确的执行步骤。",
    heroImage: "/images/skill-editor/import-deliverables.webp",
    accentText: "text-[#60A5FA]",
    accentGlow: "from-[#3B82F6]/24 via-[#3B82F6]/10 to-transparent",
    imageRing: "ring-[#3B82F6]/30",
    tipBackground: "bg-blue-500/12",
  },
  {
    title: "流程文档",
    description: "给制度、SOP 或操作手册，AI 会还原流程节点、判断条件和协作方式。",
    tip: "例如：合同审批、采购申请、入职办理，都能快速转成可复用的技能草稿。",
    heroImage: "/images/skill-editor/import-document.webp",
    accentText: "text-[#C084FC]",
    accentGlow: "from-[#A855F7]/24 via-[#A855F7]/10 to-transparent",
    imageRing: "ring-[#A855F7]/30",
    tipBackground: "bg-violet-500/12",
  },
  {
    title: "参考案例",
    description: "给历史对话、产出样例或完成记录，AI 会提取通用方法和关键判断。",
    tip: "例如：重复做过的宣传稿、汇报材料、调研任务，都能沉淀成下一次的起点。",
    heroImage: "/images/skill-editor/extract-history.webp",
    accentText: "text-[#4ADE80]",
    accentGlow: "from-[#22C55E]/24 via-[#22C55E]/10 to-transparent",
    imageRing: "ring-[#22C55E]/30",
    tipBackground: "bg-emerald-500/12",
  },
]

function getSessionTitle(session: SessionInfo, fallbackSkillId?: string) {
  return fallbackSkillId?.trim() || session.intent.trim() || "未命名技能"
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

function formatFileSize(size: number) {
  if (size < 1024) {
    return `${size} B`
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

async function loadDevelopingSkills(): Promise<DevelopingSkillItem[]> {
  const [skillEditorSessions, legacySkillSessions] = await Promise.all([
    sessionsApi.listSessions("skill_editor"),
    sessionsApi.listSessionsWithSkillData(),
  ])

  const merged = new Map<string, DevelopingSkillItem>()

  for (const session of skillEditorSessions) {
    merged.set(session.id, {
      id: session.id,
      title: getSessionTitle(session),
      status: session.status,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
    })
  }

  for (const item of legacySkillSessions) {
    const existing = merged.get(item.session.id)
    merged.set(item.session.id, {
      id: item.session.id,
      title:
        getSessionTitle(
          item.session,
          skillDisplayName({ skill_id: item.skill_id, display_name: item.display_name }) ||
            existing?.title,
        ),
      status: item.session.status,
      createdAt: item.session.created_at,
      updatedAt: item.session.updated_at,
    })
  }

  return Array.from(merged.values()).sort(
    (left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime(),
  )
}

export function SkillEditorLanding() {
  const [, setLocation] = useLocation()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [isCreating, setIsCreating] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [showCreatePanel, setShowCreatePanel] = useState(false)
  const queryClient = useQueryClient()

  // 深链导入：从技能市场（skill_registry）跳转过来时，URL 带 ?skill_id=org/name，
  // 自动建编辑会话 → 从市场拉取该技能内容 → 进入编辑器。拉取携带用户身份，
  // 无权的技能后端会返回 4xx，这里展示失败提示。
  const [importingSkillId, setImportingSkillId] = useState<string | null>(null)
  const [importError, setImportError] = useState<{ skillId: string; message: string } | null>(null)
  // 一次性守卫：组件实例（含 StrictMode 双调用、失败弹窗内的 re-render）只导入一次，
  // 防止重复建会话。
  const didImportRef = useRef(false)

  useEffect(() => {
    if (didImportRef.current) return
    const skillId = new URLSearchParams(window.location.search).get("skill_id")?.trim()
    if (!skillId) return
    didImportRef.current = true
    setImportingSkillId(skillId)

    // 失败后从 URL 去掉 skill_id，避免用户刷新/再回到本页时 remount 又触发一次导入、
    // 再刷出一个脏会话。成功时已 setLocation 离开本页，URL 自然不再带该参数。
    const stripSkillIdParam = () => {
      const url = new URL(window.location.href)
      url.searchParams.delete("skill_id")
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
    }

    void (async () => {
      let createdSessionId: string | null = null
      try {
        const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
          intent: `编辑技能: ${skillId}`,
          solution_id: "skill_editor",
        })
        createdSessionId = sessionId
        const now = new Date().toISOString()
        useSessionStore.getState().registerCreatedSession({
          id: sessionId,
          intent: `编辑技能: ${skillId}`,
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: "skill_editor",
        })

        await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/init-skill-from-registry`, {
          method: "POST",
          body: JSON.stringify({ skill_id: skillId }),
        })

        setLocation(`/sol/skill_editor/sess/${encodeURIComponent(sessionId)}`)
      } catch (error) {
        console.error("Failed to import skill for editing:", error)
        // 拉取失败：清掉刚建的空会话，否则失败深链会不断刷出脏 session。
        // 走 store 的 deleteSession（API 删除 + fetchAllSessions 刷新客户端态），而非裸
        // sessionsApi.deleteSession——后者只删服务端，最近编辑列表/侧栏会残留幻影会话。
        if (createdSessionId) {
          void useSessionStore.getState().deleteSession(createdSessionId).catch(() => {})
        }
        stripSkillIdParam()
        const status = (error as { status?: number } | null)?.status
        const message =
          status === 401 || status === 403
            ? "你没有该技能的编辑权限。"
            : status === 404
              ? "技能不存在，或已被删除。"
              : "载入失败，请稍后重试。"
        setImportError({ skillId, message })
        setImportingSkillId(null)
      }
    })()
  }, [setLocation])

  const { data: developingSkills, isLoading, isError } = useQuery({
    queryKey: ["skill-editor", "developing-skills"],
    queryFn: loadDevelopingSkills,
  })

  const filteredSkills = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const items = developingSkills ?? []
    if (!keyword) return items
    return items.filter((skill) => skill.title.toLowerCase().includes(keyword))
  }, [developingSkills, query])

  const appendFiles = (files: FileList | File[]) => {
    const nextFiles = Array.from(files)
    if (nextFiles.length === 0) {
      return
    }

    setPendingFiles((current) => {
      const merged = [...current]

      for (const file of nextFiles) {
        const exists = merged.some(
          (item) =>
            item.name === file.name &&
            item.size === file.size &&
            item.lastModified === file.lastModified,
        )

        if (!exists) {
          merged.push(file)
        }
      }

      return merged
    })
  }

  const handleFileDragEnter = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleFileDragOver = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    setIsDragOver(true)
  }

  const handleFileDragLeave = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragOver(false)
    }
  }

  const handleFileDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    appendFiles(event.dataTransfer.files)
  }

  const handleFileSelect = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (files) {
      appendFiles(files)
    }
    event.target.value = ""
  }

  const removeFile = (index: number) => {
    setPendingFiles((current) => current.filter((_, currentIndex) => currentIndex !== index))
  }

  const handleCreateSession = async () => {
    setIsCreating(true)

    try {
      const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
        intent: "技能编辑",
        solution_id: "skill_editor",
      })
      const now = new Date().toISOString()
      useSessionStore.getState().registerCreatedSession({
        id: sessionId,
        intent: "技能编辑",
        status: "created",
        created_at: now,
        updated_at: now,
        solution_id: "skill_editor",
      })

      if (pendingFiles.length > 0) {
        const result = await sessionsApi.uploadFiles(sessionId, ".", pendingFiles)
        if (result.failed.length > 0) {
          console.warn("部分文件上传失败:", result.failed)
          alert(`部分文件上传失败：${result.failed.join("、")}`)
        }
        if (result.uploaded.length > 0) {
          sessionStorage.setItem(`pending_files:${sessionId}`, JSON.stringify(result.uploaded))
        }
      }

      setLocation(`/sol/skill_editor/sess/${encodeURIComponent(sessionId)}`)
    } catch (error) {
      console.error("Failed to create skill editor session:", error)
      alert("创建技能编辑会话失败")
    } finally {
      setIsCreating(false)
    }
  }

  return (
    <div className="studio flex min-h-screen flex-col bg-background text-foreground">
      <div className="flex h-14 shrink-0 items-center border-b border-border px-5">
        <SceneBrand scene={SKILL_EDITOR_SCENE} />
      </div>
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 px-6 py-8">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-5">
          <div>
            <h1 className="text-2xl font-semibold">技能编辑器</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              查看已有技能编辑记录，也可以从资料开始创建新技能。
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ["skill-editor", "developing-skills"] })
            }}
            disabled={isLoading}
            className="inline-flex h-10 items-center gap-2 rounded-md border border-border px-3 text-sm hover:bg-accent disabled:opacity-60"
          >
            {isLoading ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
            刷新
          </button>
        </header>

        <section className="grid gap-4 lg:grid-cols-[minmax(280px,0.72fr)_minmax(0,1.28fr)]">
          <div className="rounded-lg border border-border bg-card p-5">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
                <Plus size={20} />
              </div>
              <div>
                <h2 className="text-base font-semibold">新建技能</h2>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  上传业务资料、流程文档或参考案例后开始编辑。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowCreatePanel(true)}
              className="mt-5 inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus size={16} />
              创建新技能
            </button>
          </div>

          <div className="rounded-lg border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">最近编辑</h2>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  打开最近的技能会话继续完善。
                </p>
              </div>
              {developingSkills && developingSkills.length > 0 ? (
                <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
                  {developingSkills.length} 个技能
                </span>
              ) : null}
            </div>
            <RecentSkillsPreview
              skills={(developingSkills ?? []).slice(0, 3)}
              isLoading={isLoading}
              isError={isError}
              onOpen={(sessionId) =>
                setLocation(`/sol/skill_editor/sess/${encodeURIComponent(sessionId)}`)
              }
            />
          </div>
        </section>

        <section className="min-h-[28rem] rounded-lg border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
            <div>
              <h2 className="text-base font-semibold">技能对话历史</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">
                继续编辑之前创建的技能。
              </p>
            </div>
            <label className="flex h-10 w-full items-center gap-2 rounded-md border border-border bg-background px-3 text-sm text-muted-foreground focus-within:ring-2 focus-within:ring-ring sm:w-72">
              <Search size={15} />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索技能"
                className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
              />
            </label>
          </div>
          <SkillHistoryList
            skills={filteredSkills}
            isLoading={isLoading}
            isError={isError}
            deletingId={deletingId}
            onOpen={(sessionId) =>
              setLocation(`/sol/skill_editor/sess/${encodeURIComponent(sessionId)}`)
            }
            onDelete={async (skill) => {
              if (deletingId) return
              if (!confirm(`确定要删除「${skill.title}」吗？此操作不可恢复。`)) return
              setDeletingId(skill.id)
              try {
                await sessionsApi.deleteSession(skill.id)
                await queryClient.invalidateQueries({ queryKey: ["skill-editor", "developing-skills"] })
              } catch (err) {
                console.error("Failed to delete skill:", err)
                alert("删除失败")
              } finally {
                setDeletingId(null)
              }
            }}
          />
        </section>
      </div>

      {importingSkillId ? (
        <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-4 bg-background/90 backdrop-blur-sm">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <div className="text-center">
            <div className="text-base font-medium text-foreground">正在载入技能…</div>
            <div className="mt-1 text-sm text-muted-foreground">{importingSkillId}</div>
          </div>
        </div>
      ) : null}

      <Dialog
        open={importError !== null}
        onOpenChange={(open) => {
          if (!open) setImportError(null)
        }}
      >
        <DialogContent className="max-w-md text-center" showCloseButton={false}>
          <DialogTitle className="text-lg font-semibold text-foreground">载入技能失败</DialogTitle>
          <p className="mt-2 text-sm text-muted-foreground">
            无法载入「{importError?.skillId}」。{importError?.message}
          </p>
          <button
            type="button"
            onClick={() => setImportError(null)}
            className="mt-6 inline-flex h-10 items-center justify-center rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            返回技能编辑器
          </button>
        </DialogContent>
      </Dialog>

      <Dialog open={showCreatePanel} onOpenChange={setShowCreatePanel}>
        <DialogContent
          className="max-h-[calc(100vh-3rem)] max-w-[980px] gap-0 overflow-y-auto rounded-[20px] px-7 py-7 shadow-2xl"
          showCloseButton={false}
        >
            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <DialogTitle className="text-xl font-semibold text-foreground">创建新技能</DialogTitle>
                <p className="mt-1 text-sm text-muted-foreground">
                  准备好相关资料，可以让 AI 更快地完成创建。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreatePanel(false)}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mb-6 flex items-center gap-2 text-sm text-foreground">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-violet-500/15">
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
              </span>
              <span className="font-medium">准备好相关资料，可以让 AI 更快地完成创建</span>
            </div>

            <div className="grid gap-4 lg:grid-cols-3">
              {MATERIAL_CARDS.map((card) => (
                <article
                  key={card.title}
                  className="overflow-hidden rounded-[18px] border border-border bg-muted/60 p-3"
                >
                  <div
                    className={`relative mb-4 overflow-hidden rounded-[12px] bg-muted ring-1 ${card.imageRing}`}
                  >
                    <div
                      className={`pointer-events-none absolute inset-0 bg-gradient-to-br ${card.accentGlow}`}
                    />
                    <img
                      src={card.heroImage}
                      alt={card.title}
                      className="relative h-[120px] w-full object-cover"
                    />
                  </div>
                  <h2 className="text-[17px] font-semibold leading-6 text-foreground">{card.title}</h2>
                  <p className="mt-2 min-h-[39px] text-[13px] leading-[1.5] text-muted-foreground">
                    {card.description}
                  </p>
                  <div
                    className={`mt-4 flex min-h-[68px] items-start gap-2 rounded-[10px] px-3 py-3 ${card.tipBackground}`}
                  >
                    <Lightbulb className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${card.accentText}`} />
                    <p className="text-[12px] leading-[1.5] text-secondary-foreground">{card.tip}</p>
                  </div>
                </article>
              ))}
            </div>

            <div
              className={`mt-6 overflow-hidden rounded-[16px] border border-dashed bg-input transition ${
                isDragOver ? "border-violet-400 bg-violet-500/10" : "border-border"
              }`}
              onDragEnter={handleFileDragEnter}
              onDragOver={handleFileDragOver}
              onDragLeave={handleFileDragLeave}
              onDrop={handleFileDrop}
            >
              {pendingFiles.length === 0 ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-[120px] w-full cursor-pointer flex-col items-center justify-center px-6 text-center outline-none transition hover:bg-muted/70"
                >
                  <CloudUpload className="h-6 w-6 text-secondary-foreground" />
                  <p className="mt-3 text-sm font-medium text-foreground">
                    已有资料？拖拽文件到此处，或点击上传
                  </p>
                  <p className="mt-2 text-xs leading-5 text-muted-foreground">
                    支持 Word、Excel、PDF、图片等常见格式，AI 自动识别内容类型
                  </p>
                </button>
              ) : (
                <div className="p-3">
                  <div className="flex max-h-[200px] flex-wrap gap-2 overflow-y-auto">
                    {pendingFiles.map((file, index) => (
                      <div
                        key={`${file.name}-${file.size}-${file.lastModified}`}
                        className="flex max-w-[260px] items-center gap-2 rounded-lg border border-border bg-muted/70 py-1.5 pl-3 pr-1.5"
                      >
                        <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate text-xs text-foreground">{file.name}</span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {formatFileSize(file.size)}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            removeFile(index)
                          }}
                          className="shrink-0 rounded-full p-1 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                          aria-label={`移除 ${file.name}`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-1.5 text-xs text-muted-foreground transition hover:border-ring hover:text-foreground"
                    >
                      <CloudUpload className="h-3.5 w-3.5" />
                      添加更多
                    </button>
                  </div>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileSelect}
              />
            </div>

            <div className="mt-8 flex justify-center">
              <button
                type="button"
                onClick={handleCreateSession}
                disabled={isCreating}
                className="inline-flex h-12 w-[280px] items-center justify-center gap-2 rounded-[12px] bg-[linear-gradient(135deg,hsl(var(--studio-cta-from)),hsl(var(--studio-cta-to)))] text-sm font-semibold text-[hsl(var(--studio-primary-fg))] shadow-lg transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-70"
              >
                {isCreating ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    创建中
                  </>
                ) : (
                  "开始创建 →"
                )}
              </button>
            </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function RecentSkillsPreview({
  skills,
  isLoading,
  isError,
  onOpen,
}: {
  skills: DevelopingSkillItem[]
  isLoading: boolean
  isError: boolean
  onOpen: (sessionId: string) => void
}) {
  if (isLoading) return <PanelLoading label="技能加载中" compact />
  if (isError) return <PanelEmpty title="技能列表加载失败" compact />
  if (skills.length === 0) return <PanelEmpty title="暂无最近编辑" compact />

  return (
    <div className="mt-4 grid gap-2">
      {skills.map((skill) => (
        <button
          key={skill.id}
          type="button"
          onClick={() => onOpen(skill.id)}
          className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-3 text-left hover:bg-accent"
        >
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{skill.title}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              最近更新：{formatDateTime(skill.updatedAt)}
            </div>
          </div>
          <ArrowRight size={16} className="shrink-0 text-muted-foreground" />
        </button>
      ))}
    </div>
  )
}

function SkillHistoryList({
  skills,
  isLoading,
  isError,
  deletingId,
  onOpen,
  onDelete,
}: {
  skills: DevelopingSkillItem[]
  isLoading: boolean
  isError: boolean
  deletingId: string | null
  onOpen: (sessionId: string) => void
  onDelete: (skill: DevelopingSkillItem) => void
}) {
  if (isLoading) return <PanelLoading label="技能加载中" />
  if (isError) return <PanelEmpty title="技能列表加载失败" />
  if (skills.length === 0) return <PanelEmpty title="暂无技能历史" />

  return (
    <div className="divide-y divide-border">
      {skills.map((skill) => (
        <div key={skill.id} className="group flex items-center gap-3 px-5 py-4 hover:bg-accent">
          <button
            type="button"
            onClick={() => onOpen(skill.id)}
            className="flex min-w-0 flex-1 items-center justify-between gap-4 text-left"
          >
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{skill.title}</div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>最近更新：{formatDateTime(skill.updatedAt)}</span>
                <span>状态：{SESSION_STATUS_LABELS[skill.status]}</span>
                <span>创建时间：{formatDateTime(skill.createdAt)}</span>
              </div>
            </div>
            <ArrowRight size={16} className="shrink-0 text-muted-foreground" />
          </button>
          <button
            type="button"
            onClick={() => onDelete(skill)}
            disabled={deletingId === skill.id}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition hover:bg-red-500/15 hover:text-red-500 group-hover:opacity-100 disabled:opacity-50"
            title="删除"
            aria-label={`删除 ${skill.title}`}
          >
            {deletingId === skill.id ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
          </button>
        </div>
      ))}
    </div>
  )
}

function PanelLoading({ label, compact = false }: { label: string; compact?: boolean }) {
  return (
    <div
      className={`flex items-center justify-center text-sm text-muted-foreground ${
        compact ? "mt-4 min-h-32" : "min-h-80"
      }`}
    >
      <Loader2 size={16} className="mr-2 animate-spin" />
      {label}
    </div>
  )
}

function PanelEmpty({ title, compact = false }: { title: string; compact?: boolean }) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center text-muted-foreground ${
        compact ? "mt-4 min-h-32" : "min-h-80"
      }`}
    >
      <Clock3 size={compact ? 24 : 28} />
      <div className="mt-3 text-sm font-medium">{title}</div>
    </div>
  )
}

export const SkillsPage = SkillEditorLanding
