import { createElement, useRef, type ReactNode } from "react"
import { createParseCache, incrementalParse, type ParseCache } from "./incremental"
import { parseMarkdown } from "./parse"
import { healIncompleteMarkdown } from "./heal-incomplete"
import { cn } from "../../lib/utils"
import {
  collectDefinitions,
  collectFootnoteMetadata,
  renderFootnotesSection,
  renderMdastRoot,
  type RenderContext,
} from "./render"
import { mergeAllowedTags } from "./sanitize"
import type { MarkdownRendererProps } from "./types"

/** 块与块之间的默认纵向间距/空白处理——原来包一层 `<Streamdown>` 时这些
 * 类由它内部默认附带，两处 `MarkdownContent.tsx` 都从没自己声明过，但
 * 视觉上一直依赖它（块间距、首尾块清除多余 margin）。换成自己的渲染器
 * 不能把这份默认样式弄丢，放在这里作为共享基线，调用方的 `className`
 * 追加在后面。 */
const DEFAULT_WRAPPER_CLASS = "space-y-4 whitespace-normal *:first:mt-0 *:last:mb-0"

export type {
  CodeBlockOverrides,
  LinkSafetyConfig,
  MarkdownComponents,
  MarkdownRendererProps,
  RawHtmlPlugin,
} from "./types"
export { DEFAULT_ALLOWED_TAGS, type AllowedTags } from "./sanitize"

/**
 * 增量 Markdown 渲染器：`packages/agent-react` 与 `apps/web` 两处
 * `MarkdownContent.tsx` 共用的核心引擎（对齐 `CLAUDE.md`"共享能力先做进
 * SDK 再让内置 Web 用"这条原则）。取代原来包一层 `<Streamdown>` 的做法——
 * 用真正的增量解析（`incremental.ts`）替换 streamdown 每次都重新 lex 全部
 * 已到达内容的实现，解决长回复流式渲染耗时随内容长度平方增长的问题。
 *
 * `mode="streaming"` 时：增量解析冻结前缀 + 未闭合语法降级都生效；
 * `mode="static"`（默认）时：整篇一次性解析，不做任何增量假设——这是
 * "流式与历史必须产生相同结果"这条硬规则唯一允许的例外只在真正实时直播
 * 里生效的直接体现。
 */
export function MarkdownRenderer({
  children,
  className,
  mode,
  allowedTags,
  components,
  rawHtmlPlugins,
  codeBlockOverrides,
}: MarkdownRendererProps) {
  const isStreaming = mode === "streaming"
  const cacheRef = useRef<ParseCache>(createParseCache())
  const blockCacheRef = useRef(new WeakMap<object, ReactNode>())
  const groupIdentityMapRef = useRef(new WeakMap<object, object>())
  // 冻结块跳过重新渲染靠的是"块对象引用没变就直接复用缓存的元素"，但缓存的
  // 元素是拿*当时*的 components/allowedTags/rawHtmlPlugins/codeBlockOverrides
  // 建出来的——这几个是调用方可以在任意一次渲染之间换掉的正常 prop（不是
  // 常量），换了之后如果还命中旧缓存，已经冻结的块会一直用旧配置渲染，
  // 新配置永远生效不到已经冻结的那部分内容上。这四个只要有一个换了引用，
  // 就整体清空两张缓存表，让所有块按新配置重新走一遍。
  const rendererConfigRef = useRef<{
    allowedTags: typeof allowedTags
    components: typeof components
    rawHtmlPlugins: typeof rawHtmlPlugins
    codeBlockOverrides: typeof codeBlockOverrides
  } | null>(null)
  const previousConfig = rendererConfigRef.current
  if (
    !previousConfig ||
    previousConfig.allowedTags !== allowedTags ||
    previousConfig.components !== components ||
    previousConfig.rawHtmlPlugins !== rawHtmlPlugins ||
    previousConfig.codeBlockOverrides !== codeBlockOverrides
  ) {
    blockCacheRef.current = new WeakMap()
    groupIdentityMapRef.current = new WeakMap()
    rendererConfigRef.current = { allowedTags, components, rawHtmlPlugins, codeBlockOverrides }
  }

  let root: ReturnType<typeof parseMarkdown>
  if (isStreaming) {
    const result = incrementalParse(cacheRef.current, children, { healTail: healIncompleteMarkdown })
    cacheRef.current = result.cache
    root = result.root
  } else {
    // static 模式不复用增量缓存——下一次切回 streaming 时应该从头判断是不是
    // 前缀延伸，不能带着 static 模式下的缓存状态。
    cacheRef.current = createParseCache()
    root = parseMarkdown(children)
  }

  const footnoteMetadata = collectFootnoteMetadata(root)
  const context: RenderContext = {
    components,
    allowedTags: mergeAllowedTags(allowedTags),
    rawHtmlPlugins,
    codeBlockOverrides,
    footnoteDefinitions: footnoteMetadata.footnoteDefinitions,
    footnoteOrder: footnoteMetadata.footnoteOrder,
    footnoteRefIds: footnoteMetadata.footnoteRefIds,
    footnoteRefIdByNode: footnoteMetadata.footnoteRefIdByNode,
    definitions: collectDefinitions(root),
    lastTopLevelNode: root.children.at(-1) ?? null,
    isStreaming,
  }

  const nodes = renderMdastRoot(
    root,
    context,
    isStreaming ? blockCacheRef.current : undefined,
    isStreaming ? groupIdentityMapRef.current : undefined,
  )
  const footnotes = renderFootnotesSection(context)

  return createElement("div", { className: cn(DEFAULT_WRAPPER_CLASS, className) }, ...nodes, footnotes)
}
