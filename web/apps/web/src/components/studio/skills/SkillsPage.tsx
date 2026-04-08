import { type SessionInfo, sessionsApi, useSessionStore } from "@agent/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  BookOpenText,
  BriefcaseBusiness,
  Clock3,
  History,
  Lightbulb,
  Loader2,
  Sparkles,
  Trash2,
} from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"

type SkillEditorEntryType =
  | "skill_editor:import_deliverables"
  | "skill_editor:import_document"
  | "skill_editor:extract_from_history"
  | "skill_editor:create_from_scratch"

interface EntryCard {
  entryType: SkillEditorEntryType
  title: string
  description: string
  tip: string
  icon: typeof BriefcaseBusiness
  heroImage: string
  tone: {
    cardGlow: string
    iconWrap: string
    iconColor: string
    button: string
    buttonText: string
  }
}

interface DevelopingSkillItem {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

const ENTRY_CARDS: EntryCard[] = [
  {
    entryType: "skill_editor:import_deliverables",
    title: "从业务成果导入",
    description: "上传上次的工作文件，AI 帮你复盘并整理成可复用的流程",
    tip: "把上个月报销用的 Excel 和发票传上来，AI 帮你梳理出完整的报销流程，下个月直接复用",
    icon: BriefcaseBusiness,
    heroImage: "/images/skill-editor/import-deliverables.webp",
    tone: {
      cardGlow: "from-sky-500/18 via-sky-500/6 to-transparent",
      iconWrap: "bg-sky-400/14 ring-sky-300/15",
      iconColor: "text-sky-300",
      button: "bg-sky-400 hover:bg-sky-300",
      buttonText: "text-sky-950",
    },
  },
  {
    entryType: "skill_editor:import_document",
    title: "从流程文档导入",
    description: "已有现成的操作手册或 SOP，直接解析生成可复用流程",
    tip: "把部门的《合同审批流程》传上来，AI 就能按这套规则自动帮你把关了",
    icon: BookOpenText,
    heroImage: "/images/skill-editor/import-document.webp",
    tone: {
      cardGlow: "from-violet-500/18 via-violet-500/6 to-transparent",
      iconWrap: "bg-violet-400/14 ring-violet-300/15",
      iconColor: "text-violet-300",
      button: "bg-violet-400 hover:bg-violet-300",
      buttonText: "text-violet-950",
    },
  },
  {
    entryType: "skill_editor:extract_from_history",
    title: "从历史任务提取",
    description: "之前和 AI 协作完成的任务，一键保存为可复用流程",
    tip: "上次你和 AI 一起从各部门收集数据、反复调整排版，最终发出了季度宣传稿——现在可以把这整套协作过程保存下来，下季度直接复用",
    icon: History,
    heroImage: "/images/skill-editor/extract-history.webp",
    tone: {
      cardGlow: "from-emerald-500/18 via-emerald-500/6 to-transparent",
      iconWrap: "bg-emerald-400/14 ring-emerald-300/15",
      iconColor: "text-emerald-300",
      button: "bg-emerald-400 hover:bg-emerald-300",
      buttonText: "text-emerald-950",
    },
  },
  {
    entryType: "skill_editor:create_from_scratch",
    title: "从头创建",
    description: "从零开始，用自然语言描述你的需求",
    tip: "告诉 AI：每月 25 号自动从财务系统导出报表，汇总后发到部门群里——从零搭建一套专属的自动化流程",
    icon: Sparkles,
    heroImage: "/images/skill-editor/create-scratch.webp",
    tone: {
      cardGlow: "from-amber-500/18 via-amber-500/6 to-transparent",
      iconWrap: "bg-amber-400/14 ring-amber-300/15",
      iconColor: "text-amber-300",
      button: "bg-amber-400 hover:bg-amber-300",
      buttonText: "text-amber-950",
    },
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

async function loadDevelopingSkills(): Promise<DevelopingSkillItem[]> {
  const [skillEditorSessions, legacySkillSessions] = await Promise.all([
    sessionsApi.listSessions("skill_editor:"),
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
      title: getSessionTitle(item.session, item.skill_id || existing?.title),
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
  const [creatingEntryType, setCreatingEntryType] = useState<SkillEditorEntryType | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const queryClient = useQueryClient()

  const { data: developingSkills, isLoading, isError } = useQuery({
    queryKey: ["skill-editor", "developing-skills"],
    queryFn: loadDevelopingSkills,
  })

  const handleCreateSession = async (entryType: SkillEditorEntryType) => {
    setCreatingEntryType(entryType)

    try {
      const { session_id: sessionId } = await sessionsApi.createSession("技能编辑", entryType)
      const now = new Date().toISOString()
      useSessionStore.getState().registerCreatedSession({
        id: sessionId,
        intent: "技能编辑",
        status: "created",
        created_at: now,
        updated_at: now,
        entry_type: entryType,
      })
      setLocation(`/studio/skill-editor/${encodeURIComponent(sessionId)}`)
    } catch (error) {
      console.error("Failed to create skill editor session:", error)
      alert("创建技能编辑会话失败")
    } finally {
      setCreatingEntryType(null)
    }
  }

  return (
    <div className="h-[calc(100vh-3.5rem)] overflow-y-auto bg-zinc-950 text-zinc-100">
      <div className="mx-auto max-w-[1100px] px-6 py-10">
        {/* 居中标题区 - 对齐原型图 */}
        <div className="mb-10 text-center">
          <h1 className="text-4xl font-bold tracking-tight text-white">创建新技能</h1>
          <p className="mt-3 text-sm text-zinc-400">
            选择一种方式，快速将你的经验转化为可复用的自动化流程
          </p>
        </div>

        {/* 2×2 卡片网格 - 对齐原型图 */}
        <div className="grid gap-5 md:grid-cols-2">
          {ENTRY_CARDS.map((card) => {
            const Icon = card.icon
            const isCreating = creatingEntryType === card.entryType

            return (
              <article
                key={card.entryType}
                className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900"
              >
                {/* 插画区域 */}
                <div className="relative h-40 overflow-hidden">
                  <img
                    src={card.heroImage}
                    alt={card.title}
                    className="h-full w-full object-cover"
                  />
                  <div
                    className={`absolute left-1/2 top-1/2 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-xl shadow-lg ${card.tone.iconWrap}`}
                  >
                    <Icon className={`h-5 w-5 ${card.tone.iconColor}`} />
                  </div>
                </div>

                {/* 内容区域 */}
                <div className="flex flex-col gap-3 p-5">
                  <h2 className="text-base font-semibold text-white">{card.title}</h2>
                  <p className="text-sm leading-relaxed text-zinc-400">{card.description}</p>

                  {/* 灯泡提示 */}
                  <div className="flex items-start gap-2.5 rounded-xl bg-white/[0.04] px-3.5 py-3">
                    <Lightbulb className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${card.tone.iconColor}`} />
                    <p className="text-xs leading-relaxed text-zinc-400">{card.tip}</p>
                  </div>

                  {/* 全宽按钮 - 对齐原型图 */}
                  <button
                    type="button"
                    onClick={() => handleCreateSession(card.entryType)}
                    disabled={creatingEntryType !== null}
                    className={`mt-1 inline-flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${card.tone.button} ${card.tone.buttonText}`}
                  >
                    {isCreating ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        创建中
                      </>
                    ) : (
                      <>
                        开始
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                </div>
              </article>
            )
          })}
        </div>

        {/* 开发中技能列表 */}
        {!isLoading && !isError && developingSkills && developingSkills.length > 0 && (
          <div className="mt-10">
            <h2 className="mb-4 text-lg font-semibold text-white">开发中技能</h2>
            <div className="space-y-2">
              {developingSkills.map((skill) => (
                <div
                  key={skill.id}
                  className="group flex w-full items-center gap-4 rounded-xl border border-white/8 bg-zinc-900 px-5 py-3.5 transition hover:border-white/15 hover:bg-zinc-800/80"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setLocation(`/studio/skill-editor/${encodeURIComponent(skill.id)}`)
                    }
                    className="flex min-w-0 flex-1 items-center justify-between gap-4 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-white">{skill.title}</div>
                      <div className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
                        <Clock3 className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">创建于 {formatDateTime(skill.createdAt)}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-zinc-500 transition group-hover:text-white">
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
                    className="shrink-0 rounded-lg p-1.5 text-zinc-600 opacity-0 transition hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 disabled:opacity-50"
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
