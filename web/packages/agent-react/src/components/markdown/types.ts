import type { ComponentType, JSX, ReactNode } from "react"
import type { AllowedTags } from "./sanitize"

export type { AllowedTags }

/** 标签名（标准 HTML 或者 `allowedTags` 声明的自定义标签）-> React 组件。
 * 形态对齐 streamdown 的 `components` prop，降低迁移改动量——标准标签名
 * 拿到对应的 intrinsic props 类型（比如 `pre` 覆盖组件的 `children` 能
 * 正确推断成 `ReactNode`），自定义标签名落到通用的 Record<string, unknown>。 */
export type MarkdownComponents = {
  [Key in keyof JSX.IntrinsicElements]?: ComponentType<JSX.IntrinsicElements[Key]>
} & {
  [tagName: string]: ComponentType<Record<string, unknown>> | undefined
}

/**
 * 原始 HTML 后处理钩子：解析出标签名和属性之后、渲染成 React 元素之前
 * 调用，可以按需改写属性（比如把 kebab-case 属性名双写成 camelCase）。
 * 返回值替换原有属性；不提供时原样使用 sanitize 之后的属性。
 */
export type RawHtmlPlugin = (
  tagName: string,
  attributes: Record<string, string>,
) => Record<string, string>

/** 对齐 streamdown 的 `linkSafety`——目前仓库内唯一用法是 `{ enabled: false }`
 * 显式关闭，没有消费方真的启用过跳转确认弹窗，这里只保留类型形状，
 * `enabled: true` 时暂不渲染确认弹窗（等真的有消费方需要再补）。 */
export interface LinkSafetyConfig {
  enabled: boolean
  onLinkCheck?: (url: string) => Promise<boolean> | boolean
  renderModal?: (props: { isOpen: boolean; onClose: () => void; onConfirm: () => void; url: string }) => ReactNode
}

/** 按围栏代码块的语言标注整体替换渲染（不是 `components.code` 那种"改写
 * `<code>` 内部"，而是连 `<pre>` 外壳都不要，整个块换成调用方自己的组件）。
 * 给 mermaid 这类需要跳出代码块外壳、直接渲染图表/画布的场景用；语言不在
 * 这张表里的代码块走正常的 `<pre><code class="language-xxx">` 路径。 */
export type CodeBlockOverrides = Record<string, ComponentType<{ code: string }>>

export interface MarkdownRendererProps {
  children: string
  className?: string
  /** 流式渲染传 "streaming"（打字机式增量解析 + 未闭合语法降级生效），
   * 历史静态内容传 "static"（整篇一次性解析，不做增量缓存）。 */
  mode?: "streaming" | "static"
  /** 会话 id；透传给需要区分会话的下游组件（会话内图片路径解析等）。 */
  sessionId?: string
  components?: MarkdownComponents
  /** 自定义标签的白名单声明，跟内置的标准安全标签集合叠加，不覆盖。 */
  allowedTags?: AllowedTags
  rawHtmlPlugins?: RawHtmlPlugin[]
  linkSafety?: LinkSafetyConfig
  codeBlockOverrides?: CodeBlockOverrides
}
