import { skillDisplayName, type SessionInfo, sessionsApi, useSessionStore } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  Clock3,
  CloudUpload,
  FileText,
  Lightbulb,
  Loader2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import { type ChangeEvent, type DragEvent, useRef, useState } from "react"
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
  createdAt: string
  updatedAt: string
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
  const queryClient = useQueryClient()

  const { data: developingSkills, isLoading, isError } = useQuery({
    queryKey: ["skill-editor", "developing-skills"],
    queryFn: loadDevelopingSkills,
  })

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
    <div className="studio h-[calc(100vh-3.5rem)] overflow-y-auto bg-background text-foreground">
      <div className="mx-auto max-w-[980px] px-6 py-14">
        <header className="mb-10 text-center">
          <h1 className="text-[32px] font-bold tracking-[-0.02em] text-foreground">创建新技能</h1>
        </header>

        <section className="rounded-[24px] border border-border bg-card px-7 py-7 shadow-[0_24px_80px_rgba(0,0,0,0.08)]">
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
              isDragOver
                ? "border-violet-400 bg-violet-500/10"
                : "border-border"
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
                      <span className="shrink-0 text-[10px] text-muted-foreground">{formatFileSize(file.size)}</span>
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
        </section>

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

        {!isLoading && !isError && developingSkills && developingSkills.length > 0 && (
          <div className="mt-10">
            <h2 className="mb-4 text-lg font-semibold text-foreground">开发中技能</h2>
            <div className="space-y-2">
              {developingSkills.map((skill) => (
                <div
                  key={skill.id}
                  className="group flex w-full items-center gap-4 rounded-xl border border-border bg-card px-5 py-3.5 transition hover:border-ring/30 hover:bg-muted/80"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setLocation(`/sol/skill_editor/sess/${encodeURIComponent(skill.id)}`)
                    }
                    className="flex min-w-0 flex-1 items-center justify-between gap-4 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-foreground">{skill.title}</div>
                      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                        <Clock3 className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">创建于 {formatDateTime(skill.createdAt)}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground transition group-hover:text-foreground">
                      <span className="hidden sm:inline">继续编辑</span>

                      <ArrowRight className="h-3.5 w-3.5" />
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={async (e) => {
                      e.stopPropagation()
                      if (deletingId) return
                      if (!confirm(`确定要删除「${skill.title}」吗？此操作不可恢复。`)) return
                      setDeletingId(skill.id)
                      try {
                        await sessionsApi.deleteSession(skill.id)
                        queryClient.invalidateQueries({ queryKey: ["skill-editor", "developing-skills"] })
                      } catch (err) {
                        console.error("Failed to delete skill:", err)
                        alert("删除失败")
                      } finally {
                        setDeletingId(null)
                      }
                    }}
                    disabled={deletingId === skill.id}
                    className="shrink-0 rounded-lg p-1.5 text-muted-foreground opacity-0 transition hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 disabled:opacity-50"
                    title="删除"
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
          </div>
        )}
      </div>
    </div>
  )
}

export const SkillsPage = SkillEditorLanding
