import { createContext, useContext, type ReactNode } from "react"

/**
 * 聊天区配色主题。
 *
 * `src/agent/components/chat/` 是智能助手和软件工厂共用的同一份代码，里面有大量
 * 硬编码的调色板类（text-blue-500 这种）。它们不走 CSS 变量，所以软件工厂的作用域
 * 令牌覆盖不到——工厂里照样是蓝的紫的。
 *
 * 这里用一个显式的主题枚举解决：调用方传 theme，组件按角色取类名，两边各自成立。
 * 不要在组件里直接写调色板类，加到下面的 TONE_CLASSES 里。
 */
export type ChatTheme = "assistant" | "factory"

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

/**
 * 工厂侧遵循 SWF_DESIGN.md：只有成功 / 警告 / 失败允许有颜色，
 * 进行中和思考这类过程态一律走中性灰。
 */
const TONE_CLASSES: Record<ChatTheme, Record<ChatTone, ToneStyle>> = {
  assistant: {
    running: { text: "text-blue-500", border: "border-l-blue-500", surface: "bg-blue-500/5" },
    reasoning: { text: "text-violet-600", border: "border-l-violet-500", surface: "bg-violet-500/5" },
    success: { text: "text-emerald-500", border: "border-l-emerald-500", surface: "bg-emerald-500/5" },
    warning: { text: "text-amber-500", border: "border-l-amber-500", surface: "bg-amber-500/5" },
    danger: { text: "text-red-500", border: "border-l-red-500", surface: "bg-red-500/5" },
  },
  factory: {
    running: {
      text: "text-[hsl(var(--muted-foreground))]",
      border: "border-l-[hsl(var(--swf-border-strong))]",
      surface: "bg-[hsl(var(--muted))]",
    },
    reasoning: {
      text: "text-[hsl(var(--muted-foreground))]",
      border: "border-l-[hsl(var(--swf-border-strong))]",
      surface: "bg-[hsl(var(--muted))]",
    },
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
  },
}

const ChatThemeContext = createContext<ChatTheme>("assistant")

export function ChatThemeProvider({ theme, children }: { theme: ChatTheme; children: ReactNode }) {
  return <ChatThemeContext.Provider value={theme}>{children}</ChatThemeContext.Provider>
}

/** 深层组件读主题用这个，不用把 theme 一层层往下传。 */
export function useChatTheme(): ChatTheme {
  return useContext(ChatThemeContext)
}

export function useChatTone(tone: ChatTone): ToneStyle {
  return TONE_CLASSES[useChatTheme()][tone]
}

export function chatToneStyle(theme: ChatTheme, tone: ChatTone): ToneStyle {
  return TONE_CLASSES[theme][tone]
}
