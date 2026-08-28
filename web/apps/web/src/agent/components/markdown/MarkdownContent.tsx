import { mermaid } from "@streamdown/mermaid"
import { normalizeAdjacentUrlFormatting } from "@blade-hq/agent-react"
import { Check, Copy, Download, X } from "lucide-react"
import {
  type ComponentProps,
  type ComponentPropsWithRef,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { type ExtraProps, Streamdown, defaultRehypePlugins } from "streamdown"
import { Tooltip as TooltipPrimitive } from "radix-ui"
import { getAuthedUrl } from "../../api/client"
import type { CitationEntry } from "../../lib/citations"
import { cn, copyToClipboard } from "../../lib/utils"
import { CardCodeBlock } from "../card/CardCodeBlock"

export { normalizeAdjacentUrlFormatting }

type StreamdownProps = ComponentProps<typeof Streamdown>

/** 外链直接在新标签页打开；URL 仍先经过下方 sanitize 与 harden。 */
const DIRECT_LINK_CONFIG: NonNullable<StreamdownProps["linkSafety"]> = { enabled: false }

const STREAMDOWN_PLUGINS = { mermaid } satisfies NonNullable<StreamdownProps["plugins"]>

const SYSTEM_REMINDER_TAG = "system-reminder"
const TOOL_CALL_TAG = "blade-malformed-tool-call"
const CITATION_TAG = "blade-citation-ref"
const CUSTOM_ALLOWED_TAGS: NonNullable<StreamdownProps["allowedTags"]> = {
  [SYSTEM_REMINDER_TAG]: [],
  [TOOL_CALL_TAG]: ["data-key", "data-raw"],
  [CITATION_TAG]: ["data-n"],
}
const HIDDEN_SYSTEM_REMINDER_COMPONENTS = {
  [SYSTEM_REMINDER_TAG]: () => null,
} as NonNullable<StreamdownProps["components"]>
const malformedToolCallContent = new Map<string, string>()

/**
 * Streamdown's autolink extension can consume a closing inline marker (and
 * following punctuation) when a bare URL is wrapped tightly, e.g.
 * `**https://example.com**。`. Turn the URL into an explicit markdown link
 * before parsing so the destination is unambiguous while retaining styling.
 */
type SanitizeSchema = {
  tagNames?: string[]
  attributes?: Record<string, unknown>
  [key: string]: unknown
}

const sanitizePlugin = defaultRehypePlugins.sanitize
const sanitizeFn = Array.isArray(sanitizePlugin) ? sanitizePlugin[0] : sanitizePlugin
const sanitizeSchema = (
  Array.isArray(sanitizePlugin) ? sanitizePlugin[1] : {}
) as SanitizeSchema
const hardenFn = Array.isArray(defaultRehypePlugins.harden)
  ? defaultRehypePlugins.harden[0]
  : defaultRehypePlugins.harden

function buildSanitizeAttributes(
  allowedTags: NonNullable<StreamdownProps["allowedTags"]>,
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(allowedTags).map(([tag, attributes]) => [
      tag,
      [
        ...new Set(
          attributes.flatMap((attribute) => [
            attribute,
            attribute.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
          ]),
        ),
      ],
    ]),
  )
}

function buildRehypePlugins(
  allowedTags: NonNullable<StreamdownProps["allowedTags"]>,
): NonNullable<StreamdownProps["rehypePlugins"]> {
  return Object.values({
    ...defaultRehypePlugins,
    sanitize: [
      sanitizeFn,
      {
        ...sanitizeSchema,
        tagNames: [...(sanitizeSchema.tagNames ?? []), ...Object.keys(allowedTags)],
        attributes: {
          ...(sanitizeSchema.attributes ?? {}),
          ...buildSanitizeAttributes(allowedTags),
        },
      },
    ],
    harden: [
      hardenFn,
      {
        allowedImagePrefixes: ["*"],
        allowedLinkPrefixes: ["*"],
        allowedProtocols: ["*"],
        defaultOrigin: "http://localhost",
        allowDataImages: true,
      },
    ],
  }) as NonNullable<StreamdownProps["rehypePlugins"]>
}

type PreProps = ComponentPropsWithRef<"pre"> & ExtraProps

type ToolCallProps = ComponentPropsWithRef<"span"> &
  ExtraProps & {
    "data-key"?: string
    "data-raw"?: string
    dataKey?: string
    dataRaw?: string
  }

function InlineToolCallBlock({
  children,
  node,
  "data-key": dataKeyAttribute,
  "data-raw": dataRawAttribute,
  dataKey,
  dataRaw,
  ...props
}: ToolCallProps) {
  const rawText =
    resolveCollapsedContent({
      dataKeyAttribute,
      dataRawAttribute,
      dataKey,
      dataRaw,
      node,
      children,
    }) || extractText(children).trim()
  const [open, setOpen] = useState(false)

  return (
    <span
      {...props}
      className="not-prose relative inline-flex align-baseline"
    >
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center rounded-full bg-[hsl(var(--muted))]/40 px-2 py-0.5 text-[10px] leading-none text-[hsl(var(--muted-foreground))]/70 transition-colors hover:bg-[hsl(var(--muted))]/60 hover:text-[hsl(var(--muted-foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
        aria-label="查看折叠的内容"
        aria-expanded={open}
      >
        折叠的内容
      </button>
      {open
        ? createPortal(
            <div
              className="fixed inset-0 z-[70] flex items-center justify-center bg-black/10 p-6"
              role="presentation"
              tabIndex={-1}
              onClick={(event) => {
                if (event.target === event.currentTarget) {
                  setOpen(false)
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setOpen(false)
                }
              }}
            >
              <div
                className="m-0 flex max-h-[min(520px,calc(100vh-48px))] w-[min(760px,calc(100vw-48px))] flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] text-left text-[13px] leading-6 text-[hsl(var(--popover-foreground))] shadow-xl"
                aria-label="折叠的内容"
              >
                <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-2">
                  <span className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
                    折叠的内容
                  </span>
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
                    aria-label="关闭折叠的内容"
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
                <pre className="m-0 overflow-auto px-4 py-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[hsl(var(--popover-foreground))]">
                  {rawText || children}
                </pre>
              </div>
            </div>,
            document.body,
          )
        : null}
    </span>
  )
}

type CitationRefProps = ComponentPropsWithRef<"span"> &
  ExtraProps & {
    "data-n"?: string
    dataN?: string
    citations?: Record<number, CitationEntry> | null
  }

/** `[n]` 角标的可交互渲染：hover 出来源预览（标题/来源库/原文摘录），有 preview_url
 * 就点击跳转原文。查不到证据（不该发生——注入时已经校验过，防的是极端情况下数据
 * 在渲染这一刻被清空）就静默退化回纯文本 `[n]`，不展示假的可点样式。 */
function CitationRefBlock({
  "data-n": dataNAttribute,
  dataN,
  citations,
}: CitationRefProps) {
  const n = Number(dataNAttribute ?? dataN)
  const entry = Number.isFinite(n) ? citations?.[n] : undefined

  if (!entry) return <>[{dataNAttribute ?? dataN}]</>

  const handleClick = () => {
    if (entry.previewUrl) {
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
              entry.previewUrl
                ? "cursor-pointer hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                : "cursor-default",
            )}
            aria-label={`引用来源：${entry.title}${entry.page ? ` 第 ${entry.page} 页` : ""}`}
          >
            {entry.n}
          </button>
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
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
            {entry.previewUrl ? (
              <div className="text-[10px] text-[hsl(var(--muted-foreground))]/70">点击查看原文</div>
            ) : null}
            <TooltipPrimitive.Arrow className="fill-[hsl(var(--popover))]" />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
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
  dataKey,
  dataRaw,
  node,
  children,
}: {
  dataKeyAttribute?: string
  dataRawAttribute?: string
  dataKey?: string
  dataRaw?: string
  node?: ExtraProps["node"]
  children?: unknown
}): string {
  const nodeProperties =
    node && typeof node === "object" && "properties" in node
      ? (node.properties as Record<string, unknown>)
      : undefined
  const key =
    dataKeyAttribute ??
    dataKey ??
    stringValue(nodeProperties?.["data-key"]) ??
    stringValue(nodeProperties?.dataKey) ??
    extractText(children).trim()
  const cached = key ? malformedToolCallContent.get(key) : undefined
  if (cached) return cached

  const raw =
    dataRawAttribute ??
    dataRaw ??
    stringValue(nodeProperties?.["data-raw"]) ??
    stringValue(nodeProperties?.dataRaw) ??
    ""
  return decodeCollapsedContent(raw) || extractText(children).trim()
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function CodeBlockPre({ children, node: _node, ...props }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const [hasCodeNode, setHasCodeNode] = useState(false)
  const [language, setLanguage] = useState("")

  useEffect(() => {
    const codeEl = preRef.current?.querySelector("code")
    setHasCodeNode(!!codeEl)
    setLanguage(codeEl?.className.match(/language-(\S+)/)?.[1] ?? "")
  }, [])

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
    <div className="not-prose my-3 overflow-hidden rounded-xl border border-[hsl(var(--border))]">
      <div className="flex h-[34px] items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.5] pl-3.5 pr-1.5">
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

function isExternalImageSrc(src: string): boolean {
  if (!src) return false
  if (src.startsWith("data:") || src.startsWith("blob:")) return true
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) return true
  if (src.startsWith("/")) return true
  return false
}

function decodeMarkdownPath(src: string): string {
  try {
    return decodeURIComponent(src)
  } catch {
    return src
  }
}

const MARKDOWN_IMAGE_PATTERN =
  /!\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g
function resolveSessionImageMarkdown(children: string, sessionId: string): string {
  return children.replace(
    MARKDOWN_IMAGE_PATTERN,
    (match, alt: string, angleSrc: string | undefined, plainSrc: string | undefined, title = "") => {
      const src = angleSrc ?? plainSrc
      if (!src || isExternalImageSrc(src)) {
        return match
      }

      const resolved = getAuthedUrl(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(decodeMarkdownPath(src))}`,
      )
      return `![${alt}](<${resolved}>${title})`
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

function findCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let index = 0
  while (index < text.length) {
    const fencedEnd = findFencedCodeEnd(text, index)
    if (fencedEnd !== null) {
      ranges.push([index, fencedEnd])
      index = fencedEnd
      continue
    }
    if (text[index] === "`") {
      const runLength = countRun(text, index, "`")
      const closing = text.indexOf("`".repeat(runLength), index + runLength)
      if (closing !== -1) {
        ranges.push([index, closing + runLength])
        index = closing + runLength
        continue
      }
    }
    index += 1
  }
  return ranges
}

function countRun(text: string, start: number, character: string): number {
  let end = start
  while (text[end] === character) end += 1
  return end - start
}

function findFencedCodeEnd(text: string, start: number): number | null {
  if (start > 0 && text[start - 1] !== "\n") return null
  let markerStart = start
  while (text[markerStart] === " " && markerStart - start < 3) markerStart += 1
  const marker = text[markerStart]
  if (marker !== "`" && marker !== "~") return null
  const runLength = countRun(text, markerStart, marker)
  if (runLength < 3) return null

  let lineStart = text.indexOf("\n", markerStart)
  if (lineStart === -1) return text.length
  lineStart += 1
  while (lineStart < text.length) {
    let contentStart = lineStart
    while (text[contentStart] === " " && contentStart - lineStart < 3) contentStart += 1
    if (text[contentStart] === marker && countRun(text, contentStart, marker) >= runLength) {
      const newline = text.indexOf("\n", contentStart)
      const lineEnd = newline === -1 ? text.length : newline
      const trailing = text.slice(contentStart + countRun(text, contentStart, marker), lineEnd)
      if (/^[ \t]*$/.test(trailing)) return newline === -1 ? text.length : newline + 1
    }
    const newline = text.indexOf("\n", lineStart)
    if (newline === -1) return text.length
    lineStart = newline + 1
  }
  return text.length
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

type MarkdownContentProps = StreamdownProps & {
  /** 当提供时，markdown 中相对路径的 <img> src 会解析为 session 工作区文件 URL */
  sessionId?: string
  /** 本轮里真实检索到的引用证据（见 `lib/citations.ts`）。提供时，文本里能对上号的
   * `[n]` 会渲染成可 hover 预览/点击跳转原文的角标；查不到证据的 `[n]` 原样是纯文本。 */
  citations?: Record<number, CitationEntry> | null
}

export function MarkdownContent({
  allowedTags,
  children,
  citations,
  components,
  mode,
  plugins,
  sessionId,
  ...props
}: MarkdownContentProps) {
  const resolvedChildren = useMemo(
    () => {
      if (typeof children !== "string") return children
      const withResolvedImages = sessionId ? resolveSessionImageMarkdown(children, sessionId) : children
      const normalized = normalizeAdjacentUrlFormatting(withResolvedImages)
      return collapseInlineToolCalls(injectCitationRefs(normalized, citations))
    },
    [children, citations, sessionId],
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
      code: CardCodeBlock,
      pre: CodeBlockPre,
      ...(components ?? {}),
      ...HIDDEN_SYSTEM_REMINDER_COMPONENTS,
      [TOOL_CALL_TAG]: InlineToolCallBlock,
      [CITATION_TAG]: (props: CitationRefProps) => (
        <CitationRefBlock {...props} citations={citations} />
      ),
    }),
    [citations, components],
  )
  const resolvedRehypePlugins = useMemo(
    () => buildRehypePlugins(resolvedAllowedTags),
    [resolvedAllowedTags],
  )
  const resolvedPlugins = useMemo(
    () => ({
      ...STREAMDOWN_PLUGINS,
      ...(plugins ?? {}),
    }),
    [plugins],
  )
  return (
    <Streamdown
      {...props}
      className={cn("break-words", props.className)}
      linkSafety={DIRECT_LINK_CONFIG}
      mode={mode ?? "static"}
      rehypePlugins={resolvedRehypePlugins}
      allowedTags={resolvedAllowedTags}
      components={resolvedComponents}
      plugins={resolvedPlugins}
    >
      {resolvedChildren}
    </Streamdown>
  )
}
