import { mermaid } from "@streamdown/mermaid"
import { useQuery } from "@tanstack/react-query"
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
import { apiFetch, getAuthedUrl } from "../../api/client"
import { cn, copyToClipboard } from "../../lib/utils"
import { useUiStore } from "../../stores/ui-store"
import { CardCodeBlock } from "../card/CardCodeBlock"
import { ExternalLinkDialog } from "./ExternalLinkDialog"
import { FileCardComponent, type FileCardProps } from "./FileCardComponent"

type StreamdownProps = ComponentProps<typeof Streamdown>

const LINK_SAFETY_CONFIG: NonNullable<StreamdownProps["linkSafety"]> = {
  enabled: true,
  renderModal: (props) => <ExternalLinkDialog {...props} />,
}

// Blade OS 部署的应用发布出来的端口固定在这个区间(host/deploy/manager.py 的
// DEPLOY_PORT_START/END,deploy skill 的 pick-port 复用同一个区间分配)。这类地址
// 发布在宿主机上，不是当前沙盒自己起的服务；沙盒里自己起的本地开发服务器
// (Vite/Express 这类)约定用远低于这个区间的端口，不会跟这个区间冲突。
const BLADE_OS_DEPLOY_PORT_START = 25001
const BLADE_OS_DEPLOY_PORT_END = 27000
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"])

/** 「在浏览器中打开」走的是沙盒里的 browserd(见 BrowserMirror.tsx)，运行在
 * 沙盒自己的网络命名空间里——127.0.0.1/localhost 在它自己看来就是它自己，不是
 * 宿主机。部署到 Blade OS 的应用发布在宿主机上（这类地址端口落在
 * BLADE_OS_DEPLOY_PORT_START~END 区间），原样传给 browserd 会直接连不上（实测
 * 踩过：用户点部署完的链接、选"在浏览器中打开"，面板里打不开，容易被误判成部署
 * 失败）。这里换成 host.docker.internal——沙盒和 Blade OS 共享同一台宿主机的
 * docker 网络，这个域名专门用来从容器内部访问宿主机。不能无差别把所有
 * 127.0.0.1/localhost 都改写：沙盒自己起的本地开发服务器（端口不落在这个区间）
 * 就是要用 127.0.0.1 才对，改了反而会打不开。 */
function rewriteForSandboxBrowser(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    const port = Number(url.port)
    if (
      LOOPBACK_HOSTS.has(url.hostname) &&
      port >= BLADE_OS_DEPLOY_PORT_START &&
      port <= BLADE_OS_DEPLOY_PORT_END
    ) {
      url.hostname = "host.docker.internal"
    }
    return url.toString()
  } catch {
    return rawUrl
  }
}

/** 在会话的沙盒浏览器（「浏览器」面板）中打开链接：新建归属本会话的标签页，
 * 并把右侧面板切到「浏览器」标签——不然新标签开在用户看不见的地方，等于白点。
 * 失败静默（浏览器镜像未启用等），不打断用户。
 *
 * 注意：这里不看 rightPanelAutoJump——那个开关管的是"agent 后台操作浏览器时
 * 要不要自动跟过去围观"，跟这里不是一回事：用户点"在浏览器中打开"是**直接的
 * 前台操作**，就是奔着看这个新标签去的，不该被"后台自动跳转"开关拦下来只留一个
 * 未读点。*/
async function openInSandboxBrowser(sessionId: string, url: string): Promise<void> {
  try {
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/browser/tabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: rewriteForSandboxBrowser(url) }),
    })
    const uiStore = useUiStore.getState()
    uiStore.clearRightPanelTabUnread("browser")
    uiStore.setActiveRightTab("browser")
  } catch (error) {
    console.warn("open in sandbox browser failed", error)
  }
}

const STREAMDOWN_PLUGINS = { mermaid } satisfies NonNullable<StreamdownProps["plugins"]>

const SYSTEM_REMINDER_TAG = "system-reminder"
const TOOL_CALL_TAG = "blade-malformed-tool-call"
const FILE_CARD_TAG = "blade-file-card"
const AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"
const CUSTOM_ALLOWED_TAGS: NonNullable<StreamdownProps["allowedTags"]> = {
  [SYSTEM_REMINDER_TAG]: [],
  [TOOL_CALL_TAG]: ["data-key", "data-raw"],
  [FILE_CARD_TAG]: ["data-rel-path", "data-name"],
}
const HIDDEN_SYSTEM_REMINDER_COMPONENTS = {
  [SYSTEM_REMINDER_TAG]: () => null,
} as NonNullable<StreamdownProps["components"]>
const TOOL_CALL_BLOCK_RE = /<tool_call>\s*[\s\S]*?\s*<\/tool_call>/gi
const malformedToolCallContent = new Map<string, string>()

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
/**
 * MEDIA 行。模型经常给这一行加点装饰——写成列表项、加粗、包引号、末尾补句号，
 * 这些都还是同一个意思，识别不了就会把内部标记裸露给用户，所以一并放宽。
 *
 * 尾部的包裹符用反向引用要求和开头那组一模一样：没写开头装饰就一个字符都不剥，
 * 否则 `draft_`、`报表*` 这种本来就以这些字符结尾的文件名会被削掉最后一位，
 * 卡片指向一个不存在的路径。行尾标点同理只认中文标点和逗号分号——英文句点是
 * 扩展名分隔符，不能碰。
 */
const MEDIA_LINE_RE =
  /^[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?(?<wrap>[`"'*_]*)MEDIA:[ \t]*(?<path>\S+?)\k<wrap>[ \t]*[。，、；;,]?[ \t]*$/gm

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

function stripWorkspacePrefix(path: string, sessionId: string): string | null {
  const sessionRoot = `/root/${AGENT_WORKSPACE_DIR_NAME}/${sessionId}`
  const normalizedPath = path.startsWith(sessionRoot.slice(1))
    ? `/${path}`
    : path
  if (normalizedPath === sessionRoot || normalizedPath === `${sessionRoot}/`) {
    return null
  }
  let relPath: string
  if (normalizedPath.startsWith(`${sessionRoot}/`)) {
    relPath = normalizedPath.slice(sessionRoot.length + 1)
  } else if (!normalizedPath.startsWith("/")) {
    relPath = normalizedPath.replace(/^\.\//, "")
  } else {
    return null
  }
  if (!relPath || relPath.startsWith("../") || relPath.includes("/../")) {
    return null
  }
  return relPath
}

function unwrapMediaPath(path: string): string | null {
  if (!path.startsWith("<")) return path
  const closingBracket = path.indexOf(">")
  if (closingBracket < 0) return null
  return `${path.slice(1, closingBracket)}${path.slice(closingBracket + 1)}`
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

export function collapseMediaTags(children: string, sessionId: string): string {
  return children.replace(MEDIA_LINE_RE, (match: string, _wrap: string, absPath: string) => {
    const normalizedPath = unwrapMediaPath(absPath)
    if (!normalizedPath) {
      // 流式输出里尖括号还没闭合，等后续 token 到齐再判断，先原样留着。
      return match
    }
    const relPath = stripWorkspacePrefix(normalizedPath, sessionId)
    if (!relPath) {
      // 路径不属于本会话工作区（模型写错了会话、指到了工作区外），卡片点开也是 404。
      // 但 MEDIA: 是内部标记，不能就这么摆给用户看——退化成文件名。
      return `\`${basename(normalizedPath)}\``
    }
    const name = basename(relPath)
    return `<${FILE_CARD_TAG} data-rel-path="${encodeURIComponent(relPath)}" data-name="${escapeAttribute(name)}">${escapeAttribute(name)}</${FILE_CARD_TAG}>`
  })
}

export function collapseInlineToolCalls(children: string): string {
  return children.replace(
    TOOL_CALL_BLOCK_RE,
    (match) => {
      const key = malformedToolCallKey(match)
      malformedToolCallContent.set(key, match)
      return `<${TOOL_CALL_TAG} data-key="${key}">${key}</${TOOL_CALL_TAG}>`
    },
  )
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
}

export function MarkdownContent({
  allowedTags,
  children,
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
      const withMediaCards = sessionId ? collapseMediaTags(withResolvedImages, sessionId) : withResolvedImages
      return collapseInlineToolCalls(withMediaCards)
    },
    [children, sessionId],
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
      [FILE_CARD_TAG]: (fileCardProps: FileCardProps) => (
        <FileCardComponent {...fileCardProps} sessionId={sessionId} />
      ),
    }),
    [components, sessionId],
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
  // 浏览器镜像是否可用（要求探测真的成功，不是"非 404"这种宽松判定）：这个按钮
  // 点了就直接 POST /tabs，503（沙盒未创建/browserd 未启动）时那次请求一样会失败，
  // 跟 RightPanel 判断"要不要显示标签"不是同一个问题——RightPanel 的标签打开后
  // 自己有加载态可以等 browserd 起来，这个按钮是一次性动作，等不到就该先不出现。
  const { data: hasBrowserMirror = false } = useQuery({
    queryKey: ["browser-mirror-ready", sessionId],
    queryFn: async () => {
      const resp = await apiFetch<unknown>(`/api/sessions/${sessionId}/browser/health`, {
        method: "GET",
      }).then(
        () => true,
        () => false,
      )
      return resp
    },
    enabled: Boolean(sessionId),
    staleTime: 60_000,
  })

  // 有会话上下文且浏览器镜像可用时，外链弹窗多一个「在浏览器中打开」——开进本会话的沙盒浏览器
  const linkSafety = useMemo<NonNullable<StreamdownProps["linkSafety"]>>(
    () =>
      sessionId && hasBrowserMirror
        ? {
            enabled: true,
            renderModal: (modalProps) => (
              <ExternalLinkDialog
                {...modalProps}
                onOpenInternal={() => openInSandboxBrowser(sessionId, modalProps.url)}
              />
            ),
          }
        : LINK_SAFETY_CONFIG,
    [sessionId, hasBrowserMirror],
  )

  return (
    <Streamdown
      {...props}
      className={cn("break-words [&_button[data-streamdown=link]]:max-w-full", props.className)}
      linkSafety={linkSafety}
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
