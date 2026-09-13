/**
 * 智能体图标：配置里存的是**名字**（`sparkles` / `briefcase`…），不是图片地址。
 *
 * 这份映射原来写死在 `ProdAgentPage.tsx` 里。协同空间的成员头像也要按同一组名字
 * 渲染，所以抽出来共用——两处各维护一份的话，在一边加了新图标、另一边就会把它
 * 渲染成兜底样式，而且没人会注意到。
 */
import {
  BookOpen,
  Bot,
  Briefcase,
  Bug,
  Code2,
  Cpu,
  Database,
  FlaskConical,
  Globe,
  GraduationCap,
  Hammer,
  Lightbulb,
  Megaphone,
  Palette,
  Plane,
  Shield,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Wrench,
  type LucideIcon,
} from "lucide-react"

export interface AgentIconOption {
  value: string
  label: string
  icon: LucideIcon
}

export const AGENT_ICON_OPTIONS: AgentIconOption[] = [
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

const BY_NAME = new Map(AGENT_ICON_OPTIONS.map((item) => [item.value, item.icon]))

/** 认不出的名字（老数据、配置里手填的）一律退回 Bot，而不是渲染成空白。 */
export function resolveAgentIcon(name: string | undefined | null): LucideIcon {
  return BY_NAME.get((name ?? "").trim()) ?? Bot
}
