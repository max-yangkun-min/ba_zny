/**
 * 聊天区的语义配色。
 *
 * 全站共用一套令牌（见仓库根 DESIGN.md）：中性灰负责层级，颜色只表达状态。
 * 所以「进行中」「思考中」这类过程态走中性色，只有成功 / 警告 / 失败三种结果态
 * 才允许带颜色。
 *
 * 不要在组件里直接写调色板类（text-blue-500 这种）——它们不走 CSS 变量，
 * 切主题时不会变。需要新的语义时加到下面的 TONE_CLASSES 里。
 */

/** 颜色表达的是什么，而不是它长什么样。 */
export type ChatTone =
  | "running"
  | "reasoning"
  | "success"
  | "warning"
  | "danger"

interface ToneStyle {
  text: string
  border: string
  surface: string
}

const NEUTRAL: ToneStyle = {
  text: "text-[hsl(var(--muted-foreground))]",
  border: "border-l-[hsl(var(--swf-border-strong))]",
  surface: "bg-[hsl(var(--muted))]",
}

const TONE_CLASSES: Record<ChatTone, ToneStyle> = {
  running: NEUTRAL,
  reasoning: NEUTRAL,
  success: {
    text: "text-[hsl(var(--swf-success))]",
    border: "border-l-[hsl(var(--swf-success))]",
    surface: "bg-[hsl(var(--swf-success-soft))]",
  },
  warning: {
    text: "text-[hsl(var(--swf-warning))]",
    border: "border-l-[hsl(var(--swf-warning))]",
    surface: "bg-[hsl(var(--swf-warning-soft))]",
  },
  danger: {
    text: "text-[hsl(var(--swf-danger))]",
    border: "border-l-[hsl(var(--swf-danger))]",
    surface: "bg-[hsl(var(--swf-danger-soft))]",
  },
}

export function chatTone(tone: ChatTone): ToneStyle {
  return TONE_CLASSES[tone]
}
