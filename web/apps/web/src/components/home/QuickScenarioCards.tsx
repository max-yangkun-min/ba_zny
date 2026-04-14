import { BarChart3, Code2, FileSearch, FileText, Plus, Search } from "lucide-react"

interface QuickScenarioCardsProps {
  onSelectScenario: (prompt: string) => void
  onSelectAppDev: () => void
}

const SCENARIOS = [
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
  {
    icon: Plus,
    iconColor: "hsl(var(--muted-foreground))",
    label: "更多场景",
    labelColor: "hsl(var(--muted-foreground))",
    prompt: "请根据我的目标推荐几个适合直接开始的使用场景",
  },
] as const

export function QuickScenarioCards({ onSelectScenario, onSelectAppDev }: QuickScenarioCardsProps) {
  return (
    <div className="flex w-full flex-wrap items-center justify-center gap-2.5">
      {SCENARIOS.map(({ icon: Icon, iconColor, label, labelColor, prompt }) => (
        <button
          key={label}
          type="button"
          onClick={() => onSelectScenario(prompt)}
          className="flex items-center gap-2 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Icon size={16} color={iconColor} aria-hidden="true" />
          <span className="text-[13px] font-medium" style={{ color: labelColor }}>
            {label}
          </span>
        </button>
      ))}
      <button
        type="button"
        onClick={onSelectAppDev}
        className="flex items-center gap-2 rounded-[20px] border border-[hsl(var(--border))] px-4 py-2 transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <Code2 size={16} color="#06B6D4" aria-hidden="true" />
        <span className="text-[13px] font-medium text-[hsl(var(--muted-foreground))]">应用开发</span>
      </button>
    </div>
  )
}
