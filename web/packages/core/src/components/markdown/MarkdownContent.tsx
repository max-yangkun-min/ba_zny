import { mermaid } from "@streamdown/mermaid"
import { Check, Copy, Download } from "lucide-react"
import {
  type ComponentProps,
  type ComponentPropsWithRef,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { type ExtraProps, Streamdown } from "streamdown"
import { getAuthedUrl } from "../../api/client"
import { cn, copyToClipboard } from "../../lib/utils"
import { CardCodeBlock } from "../card/CardCodeBlock"

type StreamdownProps = ComponentProps<typeof Streamdown>

const STREAMDOWN_PLUGINS = { mermaid } satisfies NonNullable<StreamdownProps["plugins"]>

const SYSTEM_REMINDER_TAG = "system-reminder"
const HIDDEN_SYSTEM_REMINDER_TAGS: NonNullable<StreamdownProps["allowedTags"]> = {
  [SYSTEM_REMINDER_TAG]: [],
}
const HIDDEN_SYSTEM_REMINDER_COMPONENTS = {
  [SYSTEM_REMINDER_TAG]: () => null,
} as NonNullable<StreamdownProps["components"]>

type PreProps = ComponentPropsWithRef<"pre"> & ExtraProps

function CodeBlockPre({ children, node: _node, ...props }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const [hasCodeNode, setHasCodeNode] = useState(false)

  useEffect(() => {
    setHasCodeNode(!!preRef.current?.querySelector("code"))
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

  return (
    <div className="relative group">
      <pre ref={preRef} {...props}>
        {children}
      </pre>
      {hasCodeNode && (
        <div className="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <button
            type="button"
            onClick={handleCopy}
            className={cn(
              "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors",
              copied
                ? "text-[hsl(var(--primary))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]",
            )}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <Download size={12} />
            <span>下载</span>
          </button>
        </div>
      )}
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

type ImgProps = ComponentProps<"img"> & ExtraProps

function decodeMarkdownPath(src: string): string {
  // markdown 解析器会把 `![](<file name.png>)` 渲染成 `src="file%20name.png"`。
  // 我们要拿到原始文件名（含空格、中文等），再交给 encodeURIComponent 编一次，
  // 否则会出现 `%20` → `%2520` 的双重编码。
  try {
    return decodeURIComponent(src)
  } catch {
    return src
  }
}

function buildSessionImageComponent(sessionId: string) {
  return function SessionImg({ src, alt, node: _node, ...rest }: ImgProps) {
    const rawSrc = typeof src === "string" ? src : ""
    const resolved = isExternalImageSrc(rawSrc)
      ? rawSrc
      : getAuthedUrl(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(decodeMarkdownPath(rawSrc))}`,
        )
    return <img {...rest} src={resolved} alt={alt ?? ""} />
  }
}

type MarkdownContentProps = StreamdownProps & {
  /** 当提供时，markdown 中相对路径的 <img> src 会解析为 session 工作区文件 URL */
  sessionId?: string
}

export function MarkdownContent({
  allowedTags,
  components,
  mode,
  plugins,
  sessionId,
  ...props
}: MarkdownContentProps) {
  const sessionImageComponents = useMemo(
    () => (sessionId ? { img: buildSessionImageComponent(sessionId) } : null),
    [sessionId],
  )
  return (
    <Streamdown
      {...props}
      mode={mode ?? "static"}
      allowedTags={{
        ...(allowedTags ?? {}),
        ...HIDDEN_SYSTEM_REMINDER_TAGS,
      }}
      components={{
        code: CardCodeBlock,
        pre: CodeBlockPre,
        ...(sessionImageComponents ?? {}),
        ...(components ?? {}),
        ...HIDDEN_SYSTEM_REMINDER_COMPONENTS,
      }}
      plugins={{
        ...STREAMDOWN_PLUGINS,
        ...(plugins ?? {}),
      }}
    />
  )
}
