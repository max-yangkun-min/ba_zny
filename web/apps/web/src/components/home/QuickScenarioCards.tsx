import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { visibleSkills } from "@/agent/lib/skill-visibility"
import { useRenderModeStore } from "@/stores/render-mode-store"
import {
  skillsApi,
  scenariosApi,
  type BladeHubScenarioResource,
  type CreateQuickScenarioPayload,
  type PreviewUrlItem,
  type QuickScenario,
  type UpdateQuickScenarioPayload,
} from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BarChart3,
  BookOpen,
  Bot,
  Briefcase,
  Bug,
  Code2,
  Cpu,
  Database,
  FileSearch,
  FileText,
  FlaskConical,
  Globe,
  GraduationCap,
  Hammer,
  Lightbulb,
  type LucideIcon,
  Megaphone,
  Palette,
  Plane,
  Plus,
  BadgeHelp,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  SquarePen,
  Download,
  Trash2,
  Wrench,
  X,
} from "lucide-react"
import type { CSSProperties } from "react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"

interface QuickScenarioCardsProps {
  onSelectScenarioPrompt: (prompt: string) => void
  onSelectCustomScenario: (scenario: QuickScenario) => void
  onSelectAppDev: () => void
}

export const BUILTIN_SCENARIOS = [
  {
    icon: FileSearch,
    label: "合同审查",
    prompt: "帮我审查以下合同，找出潜在的法律风险和不合理条款",
  },
  {
    icon: BarChart3,
    label: "数据分析",
    prompt: "帮我分析以下数据，提炼关键洞察并整理成简明结论",
  },
  {
    icon: FileText,
    label: "报告撰写",
    prompt: "帮我撰写一份结构清晰、表达专业的报告初稿",
  },
  {
    icon: Search,
    label: "信息检索",
    prompt: "帮我检索并整理这个主题的关键信息、来源和结论",
  },
] as const

/** 首页场景卡片逐个错开出现的进场延迟，配合 app.css 的 `.home-scenario-in`（design.html 2.2 节）。 */
function scenarioEntranceStyle(index: number): CSSProperties {
  return { animationDelay: `calc(150ms + var(--motion-stagger) * ${index})` }
}

/**
 * 用户自己收起来的内置场景，只存本机（localStorage）。
 *
 * 内置场景是代码里的常量，不该被用户改到服务端——那是所有人的默认值。用户想眼不见
 * 为净的只是自己这一份列表，所以按「标签」记在本地，过滤渲染即可；下方给一条
 * 「恢复默认场景」，否则收起来就再也找不回来。
 */
const HIDDEN_BUILTIN_KEY = "blade.home.hidden-builtin-scenarios"

function readHiddenBuiltins(): string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_BUILTIN_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter((label): label is string => typeof label === "string")
  } catch {
    // 读到坏数据就当没收起来过：这里没有值得打断用户的失败。
    return []
  }
}

const DEFAULT_PROMPT_TEMPLATE = '{user_input}'

type CustomIconOption = {
  value: string
  label: string
  icon: LucideIcon
}

const CUSTOM_ICON_OPTIONS: CustomIconOption[] = [
  { value: "sparkles", label: "通用", icon: Sparkles },
  { value: "briefcase", label: "办公", icon: Briefcase },
  { value: "shield-check", label: "合规", icon: ShieldCheck },
  { value: "shield", label: "安全", icon: Shield },
  { value: "database", label: "数据", icon: Database },
  { value: "code-2", label: "开发", icon: Code2 },
  { value: "cpu", label: "AI", icon: Cpu },
  { value: "bot", label: "助手", icon: Bot },
  { value: "bug", label: "排障", icon: Bug },
  { value: "flask-conical", label: "实验", icon: FlaskConical },
  { value: "stethoscope", label: "诊断", icon: Stethoscope },
  { value: "globe", label: "信息", icon: Globe },
  { value: "megaphone", label: "运营", icon: Megaphone },
  { value: "graduation-cap", label: "学习", icon: GraduationCap },
  { value: "book-open", label: "文档", icon: BookOpen },
  { value: "lightbulb", label: "创意", icon: Lightbulb },
  { value: "palette", label: "设计", icon: Palette },
  { value: "plane", label: "出行", icon: Plane },
  { value: "hammer", label: "工程", icon: Hammer },
  { value: "wrench", label: "运维", icon: Wrench },
]

const ICON_BY_VALUE: Record<string, LucideIcon> = Object.fromEntries(
  CUSTOM_ICON_OPTIONS.map((item) => [item.value, item.icon]),
)

function normalizeSkillList(items: string[]): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const skill = item.trim()
    if (!skill || seen.has(skill)) continue
    seen.add(skill)
    normalized.push(skill)
  }
  return normalized
}

function normalizePreviewRows(rows: Array<{ name: string; url: string }>): PreviewUrlItem[] {
  const normalized: PreviewUrlItem[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const name = row.name.trim()
    const url = row.url.trim()
    if (!name && !url) continue
    if (!name || !url) {
      throw new Error("预览地址每行都需要同时填写 name 和 url，或整行留空")
    }
    const key = `${name}__${url}`
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push({ name, url })
  }
  return normalized
}

function normalizeSkillSearchResults(
  items: Array<{ skill_id?: string; display_name?: string }>,
): Array<{ skillId: string; displayName: string }> {
  const normalized: Array<{ skillId: string; displayName: string }> = []
  const seen = new Set<string>()
  for (const item of items) {
    const skillId = (item.skill_id ?? "").trim()
    if (!skillId || seen.has(skillId)) continue
    seen.add(skillId)
    normalized.push({
      skillId,
      displayName: (item.display_name ?? "").trim(),
    })
  }
  return normalized
}

function filterBladeHubScenarios(
  items: BladeHubScenarioResource[],
  query: string,
): BladeHubScenarioResource[] {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return items
  return items.filter((item) => {
    const haystack = [
      item.name,
      item.resource_name,
      item.description,
      item.prompt_template,
      item.skills.join(" "),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(keyword)
  })
}

function LabelWithTip({ htmlFor, label, tip }: { htmlFor: string; label: string; tip: string }) {
  return (
    <div className="flex items-center gap-1">
      <label htmlFor={htmlFor} className="text-sm text-[hsl(var(--muted-foreground))]">
        {label}
      </label>
      <span className="group relative inline-flex">
        <BadgeHelp
          size={14}
          className="text-[hsl(var(--muted-foreground))] opacity-80 transition-opacity group-hover:opacity-100"
          aria-label="字段说明"
        />
        <span className="pointer-events-none absolute left-1/2 top-5 z-30 w-56 -translate-x-1/2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-[11px] leading-4 text-[hsl(var(--foreground))] opacity-0 shadow-[var(--swf-shadow-overlay)] transition-opacity group-hover:opacity-100">
          {tip}
        </span>
      </span>
    </div>
  )
}

function CustomScenarioModal({
  onClose,
  onSubmit,
  submitting,
  errorText,
  initialScenario,
}: {
  onClose: () => void
  onSubmit: (payload: CreateQuickScenarioPayload | UpdateQuickScenarioPayload) => void
  submitting: boolean
  errorText: string | null
  initialScenario: QuickScenario | null
}) {
  const [name, setName] = useState(initialScenario?.name ?? "")
  const [promptTemplate, setPromptTemplate] = useState(initialScenario?.prompt_template ?? DEFAULT_PROMPT_TEMPLATE)
  const [selectedSkills, setSelectedSkills] = useState<string[]>(
    initialScenario ? normalizeSkillList(initialScenario.skills) : [],
  )
  const filterSkillIds = useSkillIdFilter()
  const visibleSelectedSkills = filterSkillIds(selectedSkills)
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const [skillQuery, setSkillQuery] = useState("")
  const [skillSearchLoading, setSkillSearchLoading] = useState(false)
  const [skillOptions, setSkillOptions] = useState<Array<{ skillId: string; displayName: string }>>([])
  const [previewRows, setPreviewRows] = useState<Array<{ name: string; url: string }>>(
    initialScenario?.preview_urls.length
      ? initialScenario.preview_urls.map((item) => ({ name: item.name, url: item.url }))
      : [{ name: "", url: "" }],
  )
  const [initScript, setInitScript] = useState(initialScenario?.init_script ?? "")
  const [icon, setIcon] = useState(initialScenario?.icon || (CUSTOM_ICON_OPTIONS[0]?.value ?? "sparkles"))
  const [iconMenuOpen, setIconMenuOpen] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const iconMenuRef = useRef<HTMLDivElement | null>(null)
  const [hubDialogOpen, setHubDialogOpen] = useState(false)
  const [hubLoading, setHubLoading] = useState(false)
  const [hubError, setHubError] = useState<string | null>(null)
  const [hubSearch, setHubSearch] = useState("")
  const [hubResources, setHubResources] = useState<BladeHubScenarioResource[]>([])
  const isEditMode = initialScenario !== null

  const selectedIconOption = CUSTOM_ICON_OPTIONS.find((item) => item.value === icon) ?? CUSTOM_ICON_OPTIONS[0]
  const SelectedIcon = selectedIconOption.icon

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      if (!iconMenuRef.current) return
      if (!iconMenuRef.current.contains(event.target as Node)) {
        setIconMenuOpen(false)
      }
    }

    document.addEventListener("mousedown", onPointerDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
    }
  }, [])

  useEffect(() => {
    const query = skillQuery.trim()
    if (!query) {
      setSkillOptions([])
      setSkillSearchLoading(false)
      return
    }
    let cancelled = false
    setSkillSearchLoading(true)
    setSkillOptions([])
    const timer = window.setTimeout(async () => {
      try {
        const results = await skillsApi.searchSkills(query, 8, undefined, renderMode === "developer")
        if (cancelled) return
        const normalized = normalizeSkillSearchResults(visibleSkills(results, renderMode)).filter(
          (item) => !selectedSkills.includes(item.skillId),
        )
        setSkillOptions(normalized)
      } catch {
        if (!cancelled) {
          setSkillOptions([])
        }
      } finally {
        if (!cancelled) {
          setSkillSearchLoading(false)
        }
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [selectedSkills, skillQuery, renderMode])

  function addSkill(skillId: string) {
    const normalized = skillId.trim()
    if (!normalized) return
    setSelectedSkills((prev) => normalizeSkillList([...prev, normalized]))
    setSkillQuery("")
    setSkillOptions([])
  }

  function removeSkill(skillId: string) {
    setSelectedSkills((prev) => prev.filter((item) => item !== skillId))
  }

  async function openHubDialog() {
    setHubDialogOpen(true)
    setHubError(null)
    setHubSearch("")
    if (hubResources.length > 0) {
      return
    }
    try {
      setHubLoading(true)
      const items = await scenariosApi.listBladeHubScenarioResources(500)
      setHubResources(items)
    } catch (error) {
      setHubError((error as Error).message || "加载 BladeHub 场景失败")
    } finally {
      setHubLoading(false)
    }
  }

  function importFromBladeHub(item: BladeHubScenarioResource) {
    setName(item.name || "")
    setPromptTemplate(item.prompt_template || DEFAULT_PROMPT_TEMPLATE)
    setSelectedSkills(normalizeSkillList(item.skills))
    setPreviewRows(
      item.preview_urls.length > 0
        ? item.preview_urls.map((preview) => ({ name: preview.name, url: preview.url }))
        : [{ name: "", url: "" }],
    )
    setInitScript(item.init_script || "")
    if (item.icon.trim()) {
      setIcon(item.icon.trim())
    }
    setHubDialogOpen(false)
  }

  const filteredHubResources = useMemo(
    () => filterBladeHubScenarios(hubResources, hubSearch),
    [hubResources, hubSearch],
  )

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setLocalError(null)

    let previewUrls: PreviewUrlItem[] = []
    try {
      previewUrls = normalizePreviewRows(previewRows)
    } catch (error) {
      setLocalError((error as Error).message)
      return
    }

    onSubmit({
      name: trimmedName,
      prompt_template: promptTemplate.trim() || DEFAULT_PROMPT_TEMPLATE,
      skills: selectedSkills,
      preview_urls: previewUrls,
      init_script: initScript.trim(),
      icon,
    })
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <DialogContent
          className="max-w-xl"
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="mb-4 flex items-center justify-between gap-3">
            <DialogTitle className="text-base font-semibold text-[hsl(var(--foreground))]">
              {isEditMode ? "编辑自定义常用语" : "新增自定义常用语"}
            </DialogTitle>
            <button
              type="button"
              onClick={openHubDialog}
              className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
            >
              <Download size={12} aria-hidden="true" />
              从BladeHub导入
            </button>
          </div>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="grid gap-1 md:grid-cols-[180px_1fr]">
            <div className="flex flex-col gap-1.5" ref={iconMenuRef}>
              <span className="text-sm text-[hsl(var(--muted-foreground))]">图标</span>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setIconMenuOpen((open) => !open)}
                  className="inline-flex h-10 w-12 items-center justify-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                  aria-label="选择图标"
                  aria-expanded={iconMenuOpen}
                >
                  <SelectedIcon size={16} aria-hidden="true" />
                </button>

                {iconMenuOpen && (
                  <div className="absolute left-0 top-12 z-20 grid grid-cols-5 gap-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 shadow-[var(--swf-shadow-overlay)]">
                    {CUSTOM_ICON_OPTIONS.map((item) => {
                      const ItemIcon = item.icon
                      return (
                        <button
                          key={item.value}
                          type="button"
                          title={item.label}
                          aria-label={item.label}
                          onClick={() => {
                            setIcon(item.value)
                            setIconMenuOpen(false)
                          }}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-transparent text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <ItemIcon size={14} aria-hidden="true" />
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="scenario-name" className="text-sm text-[hsl(var(--muted-foreground))]">
                常用语名称
              </label>
              <input
                id="scenario-name"
                className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：SQL 巡检"
                required
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="prompt-template"
              label="上下文模板"
              tip="使用 {user_input} 作为占位符。发送消息时会把用户输入填充到这个模板中。"
            />
            <textarea
              id="prompt-template"
              className="min-h-[64px] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={promptTemplate}
              onChange={(event) => setPromptTemplate(event.target.value)}
              placeholder={DEFAULT_PROMPT_TEMPLATE}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="skill-search"
              label="常用语Skills"
              tip="输入关键词搜索已安装技能，点击即可加入。下方以标签组展示已选技能。"
            />
            <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] p-2">
              <input
                id="skill-search"
                className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                value={skillQuery}
                onChange={(event) => setSkillQuery(event.target.value)}
                placeholder="搜索技能，如：Office文档 / SQL / 调试"
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return
                  event.preventDefault()
                  if (skillOptions.length > 0) {
                    addSkill(skillOptions[0]?.skillId ?? "")
                    return
                  }
                  addSkill(skillQuery)
                }}
              />

              <div className="relative">
                {(skillSearchLoading || skillOptions.length > 0) && (
                  <div className="absolute left-0 right-0 top-1 z-20 max-h-40 overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-[var(--swf-shadow-overlay)]">
                    {skillSearchLoading && (
                      <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">搜索中...</p>
                    )}
                    {!skillSearchLoading &&
                      skillOptions.map((item) => (
                        <button
                          key={item.skillId}
                          type="button"
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
                          onClick={() => addSkill(item.skillId)}
                        >
                          <span className="truncate">{item.skillId}</span>
                          {item.displayName ? (
                            <span className="ml-2 truncate text-xs text-[hsl(var(--muted-foreground))]">
                              {item.displayName}
                            </span>
                          ) : null}
                        </button>
                      ))}
                  </div>
                )}
              </div>

              <div className="mt-2 flex min-h-10 flex-wrap gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                {visibleSelectedSkills.length === 0 ? (
                  <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无已选技能</span>
                ) : (
                  visibleSelectedSkills.map((skillId) => (
                    <span
                      key={skillId}
                      className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-2 py-1 text-xs text-[hsl(var(--foreground))]"
                    >
                      <span>{skillId}</span>
                      <button
                        type="button"
                        className="rounded-full p-0.5 hover:bg-[hsl(var(--background))]"
                        onClick={() => removeSkill(skillId)}
                        aria-label={`移除 ${skillId}`}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </span>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="preview-url-name-0"
              label="预览地址"
              tip="每行填写一组 name 和 url，可新增多行。"
            />
            <div className="flex flex-col gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] p-2">
              {previewRows.map((row, index) => (
                <div key={index} className="grid grid-cols-[1fr_2fr_auto] gap-2">
                  <input
                    id={`preview-url-name-${index}`}
                    className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                    value={row.name}
                    placeholder="名称"
                    onChange={(event) => {
                      const next = [...previewRows]
                      next[index] = { ...next[index], name: event.target.value }
                      setPreviewRows(next)
                    }}
                  />
                  <input
                    className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                    value={row.url}
                    placeholder="https://example.com"
                    onChange={(event) => {
                      const next = [...previewRows]
                      next[index] = { ...next[index], url: event.target.value }
                      setPreviewRows(next)
                    }}
                  />
                  <button
                    type="button"
                    className="inline-flex items-center justify-center rounded-md border border-[hsl(var(--border))] px-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                    onClick={() => {
                      if (previewRows.length === 1) {
                        setPreviewRows([{ name: "", url: "" }])
                        return
                      }
                      setPreviewRows(previewRows.filter((_, rowIndex) => rowIndex !== index))
                    }}
                    aria-label="删除预览地址行"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              ))}

              <div>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 py-1.5 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
                  onClick={() => setPreviewRows((prev) => [...prev, { name: "", url: "" }])}
                >
                  <Plus size={12} aria-hidden="true" />
                  添加一行
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="init-script"
              label="初始化脚本(实验功能,后续可能会关闭)"
              tip="可选字段。用于记录或生成会话初始化脚本内容，支持多行 bash 文本。"
            />
            <textarea
              id="init-script"
              className="min-h-[96px] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={initScript}
              onChange={(event) => setInitScript(event.target.value)}
              placeholder="#bash脚本，非必须\necho init"
            />
          </div>

          {(localError || errorText) && <p className="text-xs text-[hsl(var(--swf-danger))]">{localError ?? errorText}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
            >
              {submitting ? "提交中..." : isEditMode ? "保存修改" : "新增常用语"}
            </button>
          </div>
        </form>
        </DialogContent>
      </Dialog>

      <Dialog open={hubDialogOpen} onOpenChange={setHubDialogOpen}>
        <DialogContent className="max-w-2xl p-4" showCloseButton={false}>
          <div className="mb-3 flex items-center justify-between gap-2">
            <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">从 BladeHub 导入场景</DialogTitle>
            <button
              type="button"
              onClick={() => setHubDialogOpen(false)}
              className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              aria-label="关闭导入弹窗"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          <input
            className="mb-3 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
            value={hubSearch}
            onChange={(event) => setHubSearch(event.target.value)}
            placeholder="前端过滤：输入名称、描述或 skill 关键词"
          />

          <div className="max-h-[360px] overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.45]">
            {hubLoading ? (
              <p className="px-3 py-3 text-sm text-[hsl(var(--muted-foreground))]">加载 BladeHub 场景中...</p>
            ) : hubError ? (
              <p className="px-3 py-3 text-sm text-[hsl(var(--swf-danger))]">{hubError}</p>
            ) : filteredHubResources.length === 0 ? (
              <p className="px-3 py-3 text-sm text-[hsl(var(--muted-foreground))]">暂无可导入场景</p>
            ) : (
              filteredHubResources.map((item) => (
                <div
                  key={`${item.resource_id}-${item.name}`}
                  className="flex items-start justify-between gap-3 border-b border-[hsl(var(--border))] px-3 py-2 last:border-b-0"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-[hsl(var(--foreground))]">{item.name}</p>
                    {item.description ? (
                      <p className="mt-0.5 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                        {item.description}
                      </p>
                    ) : null}
                    <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                      skills: {filterSkillIds(item.skills).join(", ") || "无"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => importFromBladeHub(item)}
                    className="shrink-0 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
                  >
                    导入
                  </button>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function CustomScenarioCard({
  scenario,
  entranceIndex,
  onSelect,
  onDelete,
  onEdit,
  deleting,
}: {
  scenario: QuickScenario
  entranceIndex: number
  onSelect: (scenario: QuickScenario) => void
  onDelete: (scenarioId: number, scenarioName: string) => void
  onEdit: (scenario: QuickScenario) => void
  deleting: boolean
}) {
  const filterSkillIds = useSkillIdFilter()
  const visibleScenarioSkills = filterSkillIds(scenario.skills)
  const Icon = ICON_BY_VALUE[scenario.icon]

  return (
    <div
      style={scenarioEntranceStyle(entranceIndex)}
      className="home-scenario-in group relative inline-flex"
    >
      <button
        type="button"
        onClick={() => onSelect(scenario)}
        className="flex h-[34px] items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] px-3 transition-colors hover:bg-[hsl(var(--accent))]"
        title={visibleScenarioSkills.length > 0 ? `skills: ${visibleScenarioSkills.join(", ")}` : undefined}
      >
        {Icon ? (
          <Icon size={16} color="hsl(var(--muted-foreground))" aria-hidden="true" />
        ) : (
          <span className="inline-flex h-4 w-4 items-center justify-center text-sm" aria-hidden="true">
            {scenario.icon || "✨"}
          </span>
        )}
        <span className="text-[12px] font-medium text-[hsl(var(--muted-foreground))]">{scenario.name}</span>
      </button>

      <button
        type="button"
        onClick={() => onDelete(scenario.id, scenario.name)}
        disabled={deleting}
        title="删除该常用语"
        className="absolute -right-1 -top-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--accent))] focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-40"
      >
        <Trash2 size={10} aria-hidden="true" />
      </button>

      <button
        type="button"
        onClick={() => onEdit(scenario)}
        disabled={deleting}
        title="编辑该常用语"
        className="absolute -bottom-1 -right-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--accent))] focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-40"
      >
        <SquarePen size={10} aria-hidden="true" />
      </button>
    </div>
  )
}

export function QuickScenarioCards({
  onSelectScenarioPrompt,
  onSelectCustomScenario,
  onSelectAppDev,
}: QuickScenarioCardsProps) {
  const queryClient = useQueryClient()
  const [showModal, setShowModal] = useState(false)
  const [editingScenario, setEditingScenario] = useState<QuickScenario | null>(null)
  const [hiddenBuiltins, setHiddenBuiltins] = useState<string[]>(() => readHiddenBuiltins())

  const rememberHiddenBuiltins = (next: string[]) => {
    setHiddenBuiltins(next)
    try {
      window.localStorage.setItem(HIDDEN_BUILTIN_KEY, JSON.stringify(next))
    } catch {
      // 隐私模式下写不进去：本次仍然生效，只是下次打开又会回来。
    }
  }

  const visibleBuiltins = BUILTIN_SCENARIOS.filter(({ label }) => !hiddenBuiltins.includes(label))

  const { data: customScenarios = [] } = useQuery({
    queryKey: ["quick-scenarios"],
    queryFn: () => scenariosApi.listQuickScenarios(),
  })

  const createMutation = useMutation({
    mutationFn: (payload: CreateQuickScenarioPayload) => scenariosApi.createQuickScenario(payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
      setShowModal(false)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (scenarioId: number) => scenariosApi.deleteQuickScenario(scenarioId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ scenarioId, payload }: { scenarioId: number; payload: UpdateQuickScenarioPayload }) =>
      scenariosApi.updateQuickScenario(scenarioId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
      setShowModal(false)
      setEditingScenario(null)
    },
  })

  const errorText = useMemo(() => {
    const error = createMutation.error ?? updateMutation.error ?? deleteMutation.error
    if (!error) return null
    return (error as Error).message
  }, [createMutation.error, updateMutation.error, deleteMutation.error])

  return (
    <>
      <div className="flex w-full flex-col items-center gap-2">
        <div className="flex w-full flex-wrap items-center justify-center gap-2">
          {visibleBuiltins.map(({ icon: Icon, label, prompt }, index) => (
            // 悬停才出现的移除键，形态与自定义卡片的删除键一致（绝对定位浮在角上，
            // 不占布局宽度——否则那一角在不悬停时也是空的，把标题挤窄）。
            <div key={label} style={scenarioEntranceStyle(index)} className="home-scenario-in group relative inline-flex">
              <button
                type="button"
                onClick={() => onSelectScenarioPrompt(prompt)}
                className="flex h-[34px] items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] px-3 transition-colors hover:bg-[hsl(var(--accent))]"
              >
                <Icon size={16} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
                <span className="text-[12px] font-medium text-[hsl(var(--secondary-foreground))]">
                  {label}
                </span>
              </button>
              <button
                type="button"
                onClick={() => rememberHiddenBuiltins([...hiddenBuiltins, label])}
                title="从我的列表里移除（只影响你自己，可恢复）"
                aria-label={`移除内置场景 ${label}`}
                className="absolute -right-1 -top-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--accent))] focus-visible:opacity-100 group-hover:opacity-100"
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          ))}

          {customScenarios.map((scenario, index) => (
            <CustomScenarioCard
              key={scenario.id}
              scenario={scenario}
              entranceIndex={visibleBuiltins.length + index}
              onSelect={onSelectCustomScenario}
              onEdit={(target) => {
                setEditingScenario(target)
                setShowModal(true)
              }}
              onDelete={(scenarioId, scenarioName) => {
                const confirmed = window.confirm(`确认删除常用语「${scenarioName}」吗？`)
                if (!confirmed) return
                deleteMutation.mutate(scenarioId)
              }}
              deleting={deleteMutation.isPending}
            />
          ))}

          <button
            type="button"
            onClick={onSelectAppDev}
            style={scenarioEntranceStyle(visibleBuiltins.length + customScenarios.length)}
            className="home-scenario-in flex h-[34px] items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] px-3 transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <Code2 size={16} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <span className="text-[12px] font-medium text-[hsl(var(--secondary-foreground))]">软件工厂</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingScenario(null)
              setShowModal(true)
            }}
            style={scenarioEntranceStyle(visibleBuiltins.length + customScenarios.length + 1)}
            className="home-scenario-in flex h-[34px] items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] px-3 transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <Plus size={16} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <span className="text-[12px] font-medium text-[hsl(var(--secondary-foreground))]">
              自定义常用语
            </span>
          </button>
        </div>
        <div className="flex items-center gap-1">
          <a
            href="/solutions"
            onClick={(event) => {
              event.preventDefault()
              window.location.assign("/solutions")
            }}
            className="rounded-full px-2 py-1 text-[12px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            更多场景 →
          </a>
          {hiddenBuiltins.length > 0 ? (
            <button
              type="button"
              onClick={() => rememberHiddenBuiltins([])}
              className="rounded-full px-2 py-1 text-[12px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              恢复默认场景（{hiddenBuiltins.length}）
            </button>
          ) : null}
        </div>
      </div>

      {showModal && (
        <CustomScenarioModal
          onClose={() => {
            setShowModal(false)
            setEditingScenario(null)
          }}
          onSubmit={(payload) => {
            if (editingScenario) {
              updateMutation.mutate({ scenarioId: editingScenario.id, payload })
              return
            }
            createMutation.mutate(payload)
          }}
          submitting={createMutation.isPending || updateMutation.isPending}
          errorText={errorText}
          initialScenario={editingScenario}
        />
      )}
    </>
  )
}
