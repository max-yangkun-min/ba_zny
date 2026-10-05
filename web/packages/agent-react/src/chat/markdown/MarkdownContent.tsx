import { type AllowedTags, MarkdownRenderer, type MarkdownComponents, type MarkdownRendererProps } from "../../components/markdown"
import { ExternalAnchor } from "./ExternalAnchor"
import { findCodeRanges, normalizeAdjacentUrlFormatting, stripSystemReminders } from "./text"
import { Check, Copy, Download, X } from "lucide-react"
import { type ComponentPropsWithRef, isValidElement, useMemo, useRef, useState } from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"
import { useOverlayRoot } from "@blade-hq/ui/lib/overlay-container"
import { useOptionalBladeClient } from "../../context"
import { resolveSessionMarkdownAssetUrl } from "../lib/markdown-asset-url"
import { type ChatCodeProps, useChatEnvironment, useHighlightedCode } from "../runtime/environment"
import type { CitationEntry } from "../lib/citations"
import { cn, copyToClipboard } from "../../lib/utils"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"

export { normalizeAdjacentUrlFormatting }

const SYSTEM_REMINDER_TAG = "system-reminder"
const TOOL_CALL_TAG = "blade-malformed-tool-call"
const CITATION_TAG = "blade-citation-ref"
const CUSTOM_ALLOWED_TAGS: AllowedTags = {
  [SYSTEM_REMINDER_TAG]: [],
  [TOOL_CALL_TAG]: ["data-key", "data-raw"],
  [CITATION_TAG]: ["data-n"],
}
const HIDDEN_SYSTEM_REMINDER_COMPONENTS: MarkdownComponents = {
  [SYSTEM_REMINDER_TAG]: () => null,
}
/** 上面那个"渲染成 null"的兜底只在渲染器已经把开始/结束标签配成对、识别成
 * 一个完整的自定义元素之后才生效——流式过程中开始标签到达、结束标签还
 * 没写完的这段窗口期，渲染器找不到配对，会把开始标签和它后面的正文一起
 * 当成没识别出来的普通内容，按"转义成字面量"处理，内部提醒内容反而会
 * 有那么几帧暴露给用户。`stripSystemReminders` 在文本层面先兜一道：
 * 完整的一对直接删掉，只出现开始标签、直到字符串末尾都没等到配对结束
 * 标签的从开始标签起整段截断。这个函数从 `@blade-hq/agent-react` 导入——
 * 判定逻辑不允许两处各写一份（CLAUDE.md），SDK 侧是唯一实现。 */
/** 默认的代码元素：宿主注入了代码高亮就用高亮结果，否则纯文本。 */
function HighlightedCode({ className, children, "data-block-offset": _blockOffset, ...props }: ChatCodeProps) {
  const match = /language-(\S+)/.exec(className || "")
  const isInline = !className
  const raw = String(children ?? "")
  const { highlightedHtml } = useHighlightedCode(isInline ? "" : raw, isInline ? null : (match?.[1] ?? null))
  if (!isInline && highlightedHtml) {
    return (
      <code
        className={className}
        {...props}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: syntax highlighting output is generated locally
        dangerouslySetInnerHTML={{ __html: highlightedHtml }}
      />
    )
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  )
}
const malformedToolCallContent = new Map<string, string>()

// 外部链接的统一渲染（新窗口打开、断开 opener、页内锚点保持同页跳转）
// 从 `@blade-hq/agent-react` 导入——两处原来各写了一份完全相同的判定
// 逻辑，对齐 CLAUDE.md"判定逻辑不允许两处各写一份"，SDK 侧是唯一实现。

type PreProps = ComponentPropsWithRef<"pre">

type ToolCallProps = ComponentPropsWithRef<"span"> & {
  "data-key"?: string
  "data-raw"?: string
}

function InlineToolCallBlock({
  children,
  "data-key": dataKeyAttribute,
  "data-raw": dataRawAttribute,
  ...props
}: ToolCallProps) {
  const rawText =
    resolveCollapsedContent({ dataKeyAttribute, dataRawAttribute, children }) || extractText(children).trim()
  const [open, setOpen] = useState(false)

  return (
    <span {...props} className="not-prose relative inline-flex align-baseline">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center rounded-full bg-[hsl(var(--muted))]/40 px-2 py-0.5 text-[10px] leading-none text-[hsl(var(--muted-foreground))]/70 transition-colors hover:bg-[hsl(var(--muted))]/60 hover:text-[hsl(var(--muted-foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
        aria-label="查看折叠的内容"
        aria-expanded={open}
      >
        折叠的内容
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="m-0 flex max-h-[min(520px,calc(100vh-48px))] w-[min(760px,calc(100vw-48px))] flex-col gap-0 overflow-hidden p-0 text-left text-[13px] leading-6"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-2">
            <DialogTitle className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
              折叠的内容
            </DialogTitle>
            <DialogClose
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
              aria-label="关闭折叠的内容"
            >
              <X size={14} aria-hidden="true" />
            </DialogClose>
          </div>
          <pre className="m-0 overflow-auto px-4 py-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[hsl(var(--popover-foreground))]">
            {rawText || children}
          </pre>
        </DialogContent>
      </Dialog>
    </span>
  )
}

type CitationRefProps = ComponentPropsWithRef<"span"> & {
  "data-n"?: string
  citations?: Record<number, CitationEntry> | null
}

/** `[n]` 角标的可交互渲染：hover 出来源预览（标题/来源库/原文摘录），有 preview_url
 * 就点击跳转原文。查不到证据（不该发生——注入时已经校验过，防的是极端情况下数据
 * 在渲染这一刻被清空）就静默退化回纯文本 `[n]`，不展示假的可点样式。 */
function CitationRefBlock({ "data-n": dataN, citations }: CitationRefProps) {
  const overlayRoot = useOverlayRoot()
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  const n = Number(dataN)
  const entry = Number.isFinite(n) ? citations?.[n] : undefined

  if (!entry) return <>[{dataN}]</>

  const handleClick = () => {
    if (entry.snapshot) {
      setSnapshotOpen(true)
    } else if (entry.previewUrl) {
      window.open(entry.previewUrl, "_blank", "noopener,noreferrer")
    }
  }

  return (
    <TooltipPrimitive.Provider delayDuration={150}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>
          <button
            type="button"
            onClick={handleClick}
            className={cn(
              "not-prose mx-0.5 inline-flex h-4 min-w-4 shrink-0 translate-y-[-2px] items-center justify-center rounded px-1 align-super text-[10px] leading-none font-medium",
              "bg-[hsl(var(--muted))]/60 text-[hsl(var(--muted-foreground))] transition-colors",
              entry.snapshot || entry.previewUrl
                ? "cursor-pointer hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                : "cursor-default",
            )}
            aria-label={`引用来源：${entry.title}${entry.page ? ` 第 ${entry.page} 页` : ""}`}
          >
            {entry.n}
          </button>
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal container={overlayRoot}>
          <TooltipPrimitive.Content
            side="top"
            sideOffset={6}
            className="z-[70] flex max-w-sm origin-(--radix-tooltip-content-transform-origin) flex-col gap-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-3 py-2 text-left text-[12px] leading-5 whitespace-normal text-[hsl(var(--popover-foreground))] shadow-lg data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-[state=instant-open]:animate-in data-[state=instant-open]:fade-in-0 data-[state=instant-open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            <div className="font-medium">
              {entry.title}
              {entry.page ? ` · 第 ${entry.page} 页` : ""}
            </div>
            {entry.kbName ? (
              <div className="text-[11px] text-[hsl(var(--muted-foreground))]">《{entry.kbName}》</div>
            ) : null}
            {entry.text ? (
              <div className="line-clamp-4 text-[hsl(var(--muted-foreground))]">{entry.text}</div>
            ) : null}
            {entry.snapshot || entry.previewUrl ? (
              <div className="text-[10px] text-[hsl(var(--muted-foreground))]/70">点击查看原文</div>
            ) : null}
            <TooltipPrimitive.Arrow className="fill-[hsl(var(--popover))]" />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
      {entry.snapshot ? (
        <Dialog open={snapshotOpen} onOpenChange={setSnapshotOpen}>
          <DialogContent aria-describedby={undefined} className="max-h-[80vh] overflow-y-auto">
            <DialogTitle>{entry.title}</DialogTitle>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">回答时保存的原文</p>
            <div className="whitespace-pre-wrap break-words text-sm">{entry.text.slice(0, 20000)}</div>
            {entry.text.length > 20000 ? <p className="text-xs text-[hsl(var(--muted-foreground))]">原文较长，此处显示前 20000 字符；完整内容已保存在对话中。</p> : null}
            {entry.previewUrl ? <ExternalAnchor href={entry.previewUrl}>打开来源页面</ExternalAnchor> : null}
          </DialogContent>
        </Dialog>
      ) : null}
    </TooltipPrimitive.Provider>
  )
}

function extractText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (Array.isArray(value)) return value.map(extractText).join("")
  if (value && typeof value === "object" && "props" in value) {
    const props = (value as { props?: { children?: unknown } }).props
    return extractText(props?.children)
  }
  return ""
}

export function resolveCollapsedContent({
  dataKeyAttribute,
  dataRawAttribute,
  children,
}: {
  dataKeyAttribute?: string
  dataRawAttribute?: string
  children?: unknown
}): string {
  const key = dataKeyAttribute ?? extractText(children).trim()
  const cached = key ? malformedToolCallContent.get(key) : undefined
  if (cached) return cached

  return decodeCollapsedContent(dataRawAttribute) || extractText(children).trim()
}

function CodeBlockPre({ children, ...props }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)

  // 直接从子元素的 props 读，每次渲染都重新算——不能用"挂载后查一次 DOM"
  // 的方式：流式过程中围栏从 ```p 长成 ```python 时，React 会复用同一个
  // <pre> 组件实例（同一个 key/位置），只在挂载那一刻触发的 effect 不会
  // 跟着 className 的变化重新读取，语言标签会永久停留在最早读到的值。
  const codeChild = Array.isArray(children) ? children[0] : children
  const hasCodeNode = isValidElement(codeChild)
  const codeClassName = isValidElement<{ className?: string }>(codeChild) ? codeChild.props.className : undefined
  const language = codeClassName?.match(/language-(\S+)/)?.[1] ?? ""

  const getRawCode = () => preRef.current?.querySelector("code")?.textContent ?? ""

  const handleCopy = async () => {
    const ok = await copyToClipboard(getRawCode())
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const handleDownload = () => {
    const codeEl = preRef.current?.querySelector("code")
    const text = codeEl?.textContent ?? ""
    const ext = codeEl?.className.match(/language-(\S+)/)?.[1] ?? "txt"
    const blob = new Blob([text], { type: "text/plain" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `code.${ext}`
    a.click()
    URL.revokeObjectURL(url)
  }

  // 无 code 子节点（如 mermaid 等特殊 pre）时保持原样，不套代码块外壳。
  if (!hasCodeNode) {
    return (
      <div className="relative">
        <pre ref={preRef} {...props}>
          {children}
        </pre>
      </div>
    )
  }

  // 原型样式：常驻头部栏（语言标签 + 复制/下载），代码区浅底。
  return (
    <div className="blade-chat-codeblock not-prose my-3 overflow-hidden rounded-xl border border-[hsl(var(--border))]">
      <div className="blade-chat-codeblock-header flex h-[34px] items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.5] pl-3.5 pr-1.5">
        <span className="font-mono text-[12px] text-[hsl(var(--muted-foreground))]">
          {language || "code"}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={handleCopy}
            className={cn(
              "flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors",
              copied
                ? "text-[hsl(var(--primary))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
            )}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <Download size={12} />
            <span>下载</span>
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        {...props}
        className={cn(
          "blade-chat-codeblock-body",
          props.className,
          // 原型：13.5px/1.7 等宽、浅底；覆盖 prose 的继承字号与主题里手写的 pre 样式。
          "m-0! overflow-x-auto! rounded-none! border-0! bg-[hsl(var(--muted))/0.25]! px-4! py-3.5! font-mono text-[13.5px]! leading-[1.7]! [&_code]:bg-transparent! [&_code]:p-0! [&_code]:font-mono [&_code]:text-[13.5px]! [&_code]:text-[hsl(var(--foreground))]",
        )}
      >
        {children}
      </pre>
    </div>
  )
}

// Chat messages have no file directory. Keep their established workspace-root
// image behavior; file previews resolve the parsed image node below instead.
const MARKDOWN_IMAGE_PATTERN =
  /!\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g
function resolveChatImages(
  children: string,
  sessionId: string,
  buildAuthedUrl: (path: string) => string,
): string {
  return children.replace(
    MARKDOWN_IMAGE_PATTERN,
    (match, alt: string, angleSrc: string | undefined, plainSrc: string | undefined, title = "") => {
      const src = angleSrc ?? plainSrc
      if (!src) return match
      const resolved = resolveSessionMarkdownAssetUrl(src, sessionId, undefined, buildAuthedUrl)
      return resolved === src ? match : `![${alt}](<${resolved}>${title})`
    },
  )
}

export function collapseInlineToolCalls(children: string): string {
  const protectedRanges = findCodeRanges(children)
  const lower = children.toLowerCase()
  let result = ""
  let cursor = 0
  let rangeIndex = 0
  while (cursor < children.length) {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex][1] <= cursor) {
      rangeIndex += 1
    }
    const range = protectedRanges[rangeIndex]
    if (range && range[0] <= cursor) {
      result += children.slice(cursor, range[1])
      cursor = range[1]
      continue
    }

    const start = lower.indexOf("<tool_call>", cursor)
    if (start === -1) {
      result += children.slice(cursor)
      break
    }
    const containingRange = protectedRanges[rangeIndex]
    if (containingRange && start >= containingRange[0] && start < containingRange[1]) {
      result += children.slice(cursor, containingRange[1])
      cursor = containingRange[1]
      continue
    }
    const endTag = lower.indexOf("</tool_call>", start + "<tool_call>".length)
    if (endTag === -1) {
      result += children.slice(cursor)
      break
    }
    const end = endTag + "</tool_call>".length
    const match = children.slice(start, end)
    const key = malformedToolCallKey(match)
    malformedToolCallContent.set(key, match)
    result += children.slice(cursor, start)
    result += `<${TOOL_CALL_TAG} data-key="${key}">${key}</${TOOL_CALL_TAG}>`
    cursor = end
  }
  return result
}

/** `[n]` 形式的引用角标，只有在 `citations` 里能查到 n 对应的证据时才替换成可交互标签
 * `<blade-citation-ref data-n="n">`；查不到就原样留作纯文本——不给用户一个点了却没有
 * 来源的假角标。不改代码块/行内代码里的内容（跟 collapseInlineToolCalls 共用同一套
 * 代码区间检测）。故意不吃 `[1](url)`（真链接）、`[1]:`（引用定义）。
 *
 * `[1][2]` 这种紧邻的引用式链接语法（`[text][ref]`）本该保护，但模型引用多条证据时
 * 常见的写法恰好也是 `[1][2]`（两个编号紧挨着，各自代表一条证据）——不能用"后面
 * 跟 [ 就一律跳过"这种一刀切规则，否则相邻引用里靠前那个永远变不成可点角标。这里
 * 改成：只有当紧跟着的下一对方括号*不是*另一个真实存在的引用编号时，才当作引用式
 * 链接的链接文本部分处理、不转换当前这个——两边都是真实证据时，两个都转换。 */
export function injectCitationRefs(
  text: string,
  citations: Record<number, unknown> | null | undefined,
): string {
  if (!citations || Object.keys(citations).length === 0) return text
  const protectedRanges = findCodeRanges(text)
  let rangeIndex = 0
  return text.replace(/\[(\d{1,3})\](?![(:])/g, (match, digits: string, offset: number) => {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex][1] <= offset) {
      rangeIndex += 1
    }
    const range = protectedRanges[rangeIndex]
    if (range && offset >= range[0] && offset < range[1]) return match
    const n = Number(digits)
    if (!(n in citations)) return match
    const after = text.slice(offset + match.length)
    const adjacent = /^\[(\d{1,3})\]/.exec(after)
    // 紧跟着的方括号如果不是另一个真实证据，就把当前这个当成引用式链接的链接文本，
    // 原样保留——比如 [1][2] 里 2 根本不是有效引用编号时，两个都不转换。
    if (adjacent && !(Number(adjacent[1]) in citations)) return match
    return `<${CITATION_TAG} data-n="${n}"></${CITATION_TAG}>`
  })
}


function malformedToolCallKey(value: string): string {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0
  }
  return `malformed-tool-call-${Math.abs(hash).toString(36)}-${value.length.toString(36)}`
}

function decodeCollapsedContent(value: string | undefined): string {
  if (!value) return ""
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export type MarkdownContentProps = MarkdownRendererProps & {
  /** 当提供时，markdown 中相对路径的 <img> src 会解析为 session 工作区文件 URL */
  sessionId?: string
  /** 文件预览传入工作区相对路径；聊天消息不传时仍按工作区根目录解析。 */
  baseFilePath?: string
  /** 本轮里真实检索到的引用证据（见 `lib/citations.ts`）。提供时，文本里能对上号的
   * `[n]` 会渲染成可 hover 预览/点击跳转原文的角标；查不到证据的 `[n]` 原样是纯文本。 */
  citations?: Record<number, CitationEntry> | null
  /** 历史遗留 prop：streamdown 自己的代码块内置控件开关。`components.pre`/
   * `components.code` 一旦被覆盖（这里始终覆盖），streamdown 对应的默认控件
   * 本来就不会渲染，这个开关从未真正生效过——迁移后继续接受但不使用，
   * 避免所有既有调用点都要跟着改。 */
  controls?: boolean | { table?: boolean; code?: boolean; mermaid?: boolean }
}

export function MarkdownContent({
  allowedTags,
  baseFilePath,
  children,
  citations,
  components,
  controls: _controls,
  mode,
  sessionId,
  ...props
}: MarkdownContentProps) {
  const environment = useChatEnvironment()
  const client = useOptionalBladeClient()
  const buildAuthedUrl = useMemo(
    () => (path: string) => (client ? client.buildAuthedUrl(path) : path),
    [client],
  )
  const resolvedChildren = useMemo(
    () => {
      if (typeof children !== "string") return children
      const withoutReminders = stripSystemReminders(children)
      const withChatImages = sessionId && !baseFilePath
        ? resolveChatImages(withoutReminders, sessionId, buildAuthedUrl)
        : withoutReminders
      const normalized = normalizeAdjacentUrlFormatting(withChatImages)
      return collapseInlineToolCalls(injectCitationRefs(normalized, citations))
    },
    [baseFilePath, buildAuthedUrl, children, citations, sessionId],
  )
  const resolvedAllowedTags = useMemo(
    () => ({
      ...(allowedTags ?? {}),
      ...CUSTOM_ALLOWED_TAGS,
    }),
    [allowedTags],
  )
  const resolvedComponents = useMemo(
    () => ({
      code: environment.MarkdownCode ?? HighlightedCode,
      pre: CodeBlockPre,
      a: ExternalAnchor,
      ...(components ?? {}),
      img: (imageProps: ComponentPropsWithRef<"img">) => (
        <img
          {...imageProps}
          alt={imageProps.alt ?? ""}
          src={baseFilePath
            ? resolveSessionMarkdownAssetUrl(imageProps.src ?? "", sessionId, baseFilePath, buildAuthedUrl)
            : imageProps.src}
        />
      ),
      ...HIDDEN_SYSTEM_REMINDER_COMPONENTS,
      [TOOL_CALL_TAG]: InlineToolCallBlock,
      [CITATION_TAG]: (props: CitationRefProps) => (
        <CitationRefBlock {...props} citations={citations} />
      ),
    }),
    [baseFilePath, buildAuthedUrl, citations, components, environment.MarkdownCode, sessionId],
  )
  return (
    <MarkdownRenderer
      {...props}
      className={cn("blade-chat-markdown break-words", props.className)}
      mode={mode ?? "static"}
      allowedTags={resolvedAllowedTags}
      components={resolvedComponents}
      codeBlockOverrides={environment.markdownCodeBlocks}
      sessionId={sessionId}
    >
      {resolvedChildren}
    </MarkdownRenderer>
  )
}
