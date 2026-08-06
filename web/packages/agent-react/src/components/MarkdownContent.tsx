import { Check, Copy } from "lucide-react"
import {
  type ComponentProps,
  type ComponentPropsWithRef,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { type ExtraProps, Streamdown } from "streamdown"
import { FILE_CARD_TAG, collapseMediaTags } from "../lib/media-tags"
import { cn, copyToClipboard } from "../lib/utils"
import { FileCard, type FileCardProps } from "./FileCard"

type StreamdownProps = ComponentProps<typeof Streamdown>

/** 平台内部提醒标记：不属于给用户看的内容，渲染前整段剥掉。 */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

type PreProps = ComponentPropsWithRef<"pre"> & ExtraProps

/** 代码块外壳：常驻头部栏（语言标签 + 复制按钮），代码区浅底。 */
function CodeBlockPre({ children, node: _node, ...props }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const [language, setLanguage] = useState("")

  // DOM 测量：语言标签写在内层 code 的 className 上，只能挂载后读取。
  useEffect(() => {
    const codeEl = preRef.current?.querySelector("code")
    setLanguage(codeEl?.className.match(/language-(\S+)/)?.[1] ?? "")
  }, [])

  const handleCopy = async () => {
    const ok = await copyToClipboard(preRef.current?.querySelector("code")?.textContent ?? "")
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div className="blade-chat-codeblock not-prose my-3 overflow-hidden rounded-xl border border-[hsl(var(--border))]">
      <div className="blade-chat-codeblock-header flex h-[34px] items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.5] pl-3.5 pr-1.5">
        <span className="font-mono text-[12px] text-[hsl(var(--muted-foreground))]">
          {language || "code"}
        </span>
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
      </div>
      <pre
        ref={preRef}
        {...props}
        className={cn(props.className, "blade-chat-codeblock-body m-0 overflow-x-auto")}
      >
        {children}
      </pre>
    </div>
  )
}

type AnchorProps = ComponentPropsWithRef<"a"> & ExtraProps

/** 链接一律新窗口打开并断开 opener，SDK 不接管站内跳转。 */
function ExternalAnchor({ node: _node, children, ...props }: AnchorProps) {
  return (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

const MARKDOWN_COMPONENTS = {
  pre: CodeBlockPre,
  a: ExternalAnchor,
} as NonNullable<StreamdownProps["components"]>

/**
 * 文件卡片标签要显式过 sanitize 白名单，否则标签和属性都会被消毒掉。属性名写的是 HAST
 * 形式（`data-path` 解析进 HAST 后叫 `dataPath`）；kebab-case 那两个是防御性冗余，
 * 万一 streamdown 换了属性名的处理方式也不至于静默丢属性。
 *
 * 注意不要给 Streamdown 传自定义 rehypePlugins——那样 streamdown 就不会再自动把这里声明的
 * 标签合并进它的 sanitize schema，白名单会静默失效。
 */
const CUSTOM_ALLOWED_TAGS = {
  [FILE_CARD_TAG]: ["dataPath", "dataName", "data-path", "data-name"],
} as NonNullable<StreamdownProps["allowedTags"]>

export interface MarkdownContentProps {
  children: string
  className?: string
  /** 流式渲染传 "streaming"，历史静态内容默认 "static"。 */
  mode?: "streaming" | "static"
  /**
   * 会话 id。传了才会把 `MEDIA:` 行折叠成文件下载卡片——下载要用它。
   * 不要给用户消息传：用户自己在输入框打一行 `MEDIA:` 不该被当成平台产物。
   */
  sessionId?: string
}

/**
 * SDK 版 Markdown 渲染：附带代码块复制按钮、智能体产出文件的下载卡片；
 * 相比第一方版本去掉了 mermaid、外链确认弹窗与文件预览。
 */
export function MarkdownContent({ children, className, mode, sessionId }: MarkdownContentProps) {
  const streaming = mode === "streaming"
  const resolvedChildren = useMemo(() => {
    const withoutReminders = children.replace(SYSTEM_REMINDER_RE, "")
    if (!sessionId) return withoutReminders
    return collapseMediaTags(withoutReminders, { streaming })
  }, [children, sessionId, streaming])

  const components = useMemo(
    () =>
      ({
        ...MARKDOWN_COMPONENTS,
        [FILE_CARD_TAG]: (fileCardProps: FileCardProps) => (
          <FileCard {...fileCardProps} sessionId={sessionId} />
        ),
      }) as NonNullable<StreamdownProps["components"]>,
    [sessionId],
  )

  return (
    <Streamdown
      // Streamdown 外层 memo 不比较 components，光换 sessionId 可能留着旧闭包，
      // 卡片就会拿旧会话去下载。挂 key 强制重建，切会话本来也要换内容。
      key={sessionId ?? "no-session"}
      className={cn("blade-chat-markdown break-words", className)}
      mode={mode ?? "static"}
      components={components}
      allowedTags={CUSTOM_ALLOWED_TAGS}
    >
      {resolvedChildren}
    </Streamdown>
  )
}
