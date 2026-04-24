import {
  scenariosApi,
  type CreateQuickScenarioPayload,
  type PreviewUrlItem,
  type QuickScenario,
} from "@agent/core"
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
  LucideIcon,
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
  Trash2,
  Wrench,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

interface QuickScenarioCardsProps {
  onSelectScenarioPrompt: (prompt: string) => void
  onSelectCustomScenario: (scenario: QuickScenario) => void
  onSelectAppDev: () => void
}

const BUILTIN_SCENARIOS = [
  {
    icon: FileSearch,
    iconColor: "#8B5CF6",
    label: "合同审查",
    labelColor: "hsl(var(--muted-foreground))",
    prompt: "帮我审查以下合同，找出潜在的法律风险和不合理条款",
  },
  {
    icon: BarChart3,
    iconColor: "#3B82F6",
    label: "数据分析",
    labelColor: "hsl(var(--muted-foreground))",
    prompt: "帮我分析以下数据，提炼关键洞察并整理成简明结论",
  },
  {
    icon: FileText,
    iconColor: "#22C55E",
    label: "报告撰写",
    labelColor: "hsl(var(--muted-foreground))",
    prompt: "帮我撰写一份结构清晰、表达专业的报告初稿",
  },
  {
    icon: Search,
    iconColor: "#F97316",
    label: "信息检索",
    labelColor: "hsl(var(--muted-foreground))",
    prompt: "帮我检索并整理这个主题的关键信息、来源和结论",
  },
] as const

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

function parseSkills(input: string): string[] {
  const values = input
    .split(/\r?\n/g)
    .map((item) => item.trim())
    .filter(Boolean)

  return Array.from(new Set(values))
}

function parsePreviewUrlsJson(input: string): PreviewUrlItem[] {
  const text = input.trim()
  if (!text) return []
  const data = JSON.parse(text)
  if (!Array.isArray(data)) {
    throw new Error("预览地址 JSON 必须是数组")
  }
  const normalized: PreviewUrlItem[] = []
  for (const item of data) {
    if (!item || typeof item !== "object") continue
    const name = typeof item.name === "string" ? item.name.trim() : ""
    const url = typeof item.url === "string" ? item.url.trim() : ""
    if (!name || !url) continue
    normalized.push({ name, url })
  }
  return normalized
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
        <span className="pointer-events-none absolute left-1/2 top-5 z-30 w-56 -translate-x-1/2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-[11px] leading-4 text-[hsl(var(--foreground))] opacity-0 shadow-lg transition-opacity group-hover:opacity-100">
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
}: {
  onClose: () => void
  onSubmit: (payload: CreateQuickScenarioPayload) => void
  submitting: boolean
  errorText: string | null
}) {
  const [name, setName] = useState("")
  const [promptTemplate, setPromptTemplate] = useState(DEFAULT_PROMPT_TEMPLATE)
  const [skillsText, setSkillsText] = useState("")
  const [previewUrlsJson, setPreviewUrlsJson] = useState("")
  const [initScript, setInitScript] = useState("")
  const [icon, setIcon] = useState(CUSTOM_ICON_OPTIONS[0]?.value ?? "sparkles")
  const [iconMenuOpen, setIconMenuOpen] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const iconMenuRef = useRef<HTMLDivElement | null>(null)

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

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setLocalError(null)

    let previewUrls: PreviewUrlItem[] = []
    try {
      previewUrls = parsePreviewUrlsJson(previewUrlsJson)
    } catch (error) {
      setLocalError((error as Error).message)
      return
    }

    onSubmit({
      name: trimmedName,
      prompt_template: promptTemplate.trim() || DEFAULT_PROMPT_TEMPLATE,
      skills: parseSkills(skillsText),
      preview_urls: previewUrls,
      init_script: initScript.trim(),
      icon,
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-xl rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-xl">
        <h2 className="mb-4 text-base font-semibold text-[hsl(var(--foreground))]">新增自定义场景</h2>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="grid gap-1 md:grid-cols-[180px_1fr]">
            <div className="flex flex-col gap-1.5" ref={iconMenuRef}>
              <label className="text-sm text-[hsl(var(--muted-foreground))]">图标</label>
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
                  <div className="absolute left-0 top-12 z-20 grid grid-cols-5 gap-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 shadow-lg">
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
              <label htmlFor="scenario-name" className="text-sm text-[hsl(var(--muted-foreground))]">场景名称</label>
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
              label="提示词模板"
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
            <label htmlFor="skills" className="text-sm text-[hsl(var(--muted-foreground))]">Skills 列表（每行一个，使用 `\n` 分割）</label>
            <textarea
              id="skills"
              className="min-h-[64px] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={skillsText}
              onChange={(event) => setSkillsText(event.target.value)}
              placeholder={"skill-a\nskill-b"}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="preview-urls-json"
              label="预览地址 JSON（list: name,url）"
              tip='填写 JSON 数组，如 [{"name":"预览1","url":"https://example.com"}]。留空表示无预览地址。'
            />
            <textarea
              id="preview-urls-json"
              className="min-h-[72px] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={previewUrlsJson}
              onChange={(event) => setPreviewUrlsJson(event.target.value)}
              placeholder={'[{"name":"预览1","url":"https://example.com"}]'}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="init-script"
              label="初始化脚本"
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

          {(localError || errorText) && <p className="text-xs text-red-400">{localError ?? errorText}</p>}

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
              {submitting ? "提交中..." : "新增场景"}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

function CustomScenarioCard({
  scenario,
  onSelect,
  onDelete,
  deleting,
}: {
  scenario: QuickScenario
  onSelect: (scenario: QuickScenario) => void
  onDelete: (scenarioId: number, scenarioName: string) => void
  deleting: boolean
}) {
  const Icon = ICON_BY_VALUE[scenario.icon]

  return (
    <div className="group relative inline-flex">
      <button
        type="button"
        onClick={() => onSelect(scenario)}
        className="flex items-center gap-2 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
        title={scenario.skills.length > 0 ? `skills: ${scenario.skills.join(", ")}` : undefined}
      >
        {Icon ? (
          <Icon size={16} color="hsl(var(--muted-foreground))" aria-hidden="true" />
        ) : (
          <span className="inline-flex h-4 w-4 items-center justify-center text-sm" aria-hidden="true">
            {scenario.icon || "✨"}
          </span>
        )}
        <span className="text-[13px] font-medium text-[hsl(var(--muted-foreground))]">{scenario.name}</span>
      </button>

      <button
        type="button"
        onClick={() => onDelete(scenario.id, scenario.name)}
        disabled={deleting}
        title="删除该场景"
        className="absolute -right-1 -top-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--accent))] group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-40"
      >
        <Trash2 size={10} aria-hidden="true" />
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

  const errorText = useMemo(() => {
    const error = createMutation.error ?? deleteMutation.error
    if (!error) return null
    return (error as Error).message
  }, [createMutation.error, deleteMutation.error])

  return (
    <>
      <div className="flex w-full flex-wrap items-center justify-center gap-2.5">
        {BUILTIN_SCENARIOS.map(({ icon: Icon, iconColor, label, labelColor, prompt }) => (
          <button
            key={label}
            type="button"
            onClick={() => onSelectScenarioPrompt(prompt)}
            className="flex items-center gap-2 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <Icon size={16} color={iconColor} aria-hidden="true" />
            <span className="text-[13px] font-medium" style={{ color: labelColor }}>
              {label}
            </span>
          </button>
        ))}

        {customScenarios.map((scenario) => (
          <CustomScenarioCard
            key={scenario.id}
            scenario={scenario}
            onSelect={onSelectCustomScenario}
            onDelete={(scenarioId, scenarioName) => {
              const confirmed = window.confirm(`确认删除场景「${scenarioName}」吗？`)
              if (!confirmed) return
              deleteMutation.mutate(scenarioId)
            }}
            deleting={deleteMutation.isPending}
          />
        ))}

        <button
          type="button"
          onClick={() => setShowModal(true)}
          className="flex items-center gap-0 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Plus size={16} color="hsl(var(--muted-foreground))" aria-hidden="true" />
          <span className="text-[13px] font-medium text-[hsl(var(--muted-foreground))]">更多场景</span>
        </button>

        <button
          type="button"
          onClick={onSelectAppDev}
          className="flex items-center gap-0 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Code2 size={16} color="#06B6D4" aria-hidden="true" />
          <span className="text-[13px] font-medium text-[hsl(var(--muted-foreground))]">应用开发</span>
        </button>
      </div>

      {showModal && (
        <CustomScenarioModal
          onClose={() => setShowModal(false)}
          onSubmit={(payload) => createMutation.mutate(payload)}
          submitting={createMutation.isPending}
          errorText={errorText}
        />
      )}
    </>
  )
}
