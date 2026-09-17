import { Check, Copy } from "lucide-react"
import { type ComponentPropsWithRef, isValidElement, useMemo, useRef, useState } from "react"
import { MarkdownRenderer, type MarkdownComponents } from "./markdown"
import { cn, copyToClipboard } from "../lib/utils"

/** 平台内部提醒标记：不属于给用户看的内容，渲染前整段剥掉。 */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi
/** 流式过程中开始标记已经到达、结束标记还没写完时，上面那条要求"结束标记
 * 也在"的正则匹配不上，整段（含开始标记本身）会原样穿透到渲染层——渲染层
 * 找不到配对的结束标签，会把它和后面的正文都当成没识别出来的自定义标签，
 * 按"转义成字面量"处理，内部提醒的部分内容反而暴露给了用户。这条兜底：
 * 只要出现了开始标记但直到字符串末尾都没等到配对的结束标记，从开始标记
 * 起截断整段——宁可这一帧少显示一截正文，也不能让内部内容有任何一帧
 * 可见。真正的结束标记到达后，上面那条正则会接管，恢复正常显示。 */
const INCOMPLETE_SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*$/i

/** 找出文本里已经闭合的代码区间（围栏代码块 + 行内代码），跟
 * `heal-incomplete.ts` 里同名逻辑的用途一样——`stripSystemReminders` 在
 * markdown 解析之前对原始文本操作，不感知代码块/行内代码，用户把
 * `<system-reminder>` 当字面例子写在反引号里讨论、或者代码示例里恰好
 * 出现完整的标记形状，都不应该被当成真的内部提醒删掉。 */
function findCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let index = 0
  while (index < text.length) {
    if (text[index] === "`") {
      let runLength = 0
      while (text[index + runLength] === "`") runLength += 1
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

/** 内置 Web（`apps/web/src/agent/components/markdown/MarkdownContent.tsx`）
 * 有一份同名同签名的实现，两处共用同一套"跳过代码区间"的判定逻辑，改动
 * 时要一起确认。这里作为 SDK 侧的规范实现导出，内置 Web 直接复用，不要
 * 各写一份（对齐 CLAUDE.md"判定逻辑不许各写一份"）。 */
export function stripSystemReminders(text: string): string {
  const protectedRanges = findCodeRanges(text)
  const isProtected = (index: number) => protectedRanges.some(([start, end]) => index >= start && index < end)

  const incompleteMatch = INCOMPLETE_SYSTEM_REMINDER_RE.exec(text)
  const truncated =
    incompleteMatch && !isProtected(incompleteMatch.index) ? text.slice(0, incompleteMatch.index) : text

  return truncated.replace(SYSTEM_REMINDER_RE, (match: string, offset: number) =>
    isProtected(offset) ? match : "",
  )
}

/** Keep inline formatting markers from being consumed by URL autolinking. */
export function normalizeAdjacentUrlFormatting(value: string): string {
  const protectedSegments: string[] = []
  const protectedValue = value.replace(/(`{1,3}[\s\S]*?`{1,3}|\[[^\]]*\]\([^)]*\))/g, (segment) => {
    const index = protectedSegments.push(segment) - 1
    return `blade-url-protected-${index}-marker`
  })
  const normalized = protectedValue.replace(
    /(\*\*|__|~~|\*|_)(https?:\/\/[^\s<>]+?)\1(?=[\s。，、！？；：,.!?;:]|$)/g,
    (_, marker: string, url: string) => `${marker}[${url}](<${url}>)${marker}`,
  )
  return normalized.replace(/blade-url-protected-(\d+)-marker/g, (_, index: string) => protectedSegments[Number(index)])
}

type PreProps = ComponentPropsWithRef<"pre">

/** 代码块外壳：常驻头部栏（语言标签 + 复制按钮），代码区浅底。 */
function CodeBlockPre({ children, ...props }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)

  // 直接从子元素（渲染器传入的 <code className="language-xxx">）的 props
  // 读语言，每次渲染都重新算——不能用"挂载后查一次 DOM"的方式：流式过程
  // 中围栏从 ```p 长成 ```python 时，React 会复用同一个 <pre> 组件实例
  // （同一个 key/位置），只在挂载那一刻触发的 effect 不会跟着 className
  // 的变化重新读取，语言标签会永久停留在最早读到的那个值。
  const codeChild = Array.isArray(children) ? children[0] : children
  const codeClassName = isValidElement<{ className?: string }>(codeChild)
    ? codeChild.props.className
    : undefined
  const language = codeClassName?.match(/language-(\S+)/)?.[1] ?? ""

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
            "flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors",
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

type AnchorProps = ComponentPropsWithRef<"a">

/** 链接一律新窗口打开并断开 opener，SDK 不接管站内跳转。
 * 页内锚点（脚注引用/回链这类 `href="#fn-note"`）不能套"新窗口打开"这套
 * 逻辑——新开一个标签页访问 `#片段` 只是把整篇文档重新打开一次，不是
 * 滚动到页内位置，会破坏脚注的跳转体验。只有真正的外部链接才需要新窗口
 * + 断开 opener。导出给内置 Web 直接复用——两处原来各写了一份完全相同的
 * 判定逻辑，对齐 CLAUDE.md"判定逻辑不允许两处各写一份"。 */
export function ExternalAnchor({ children, href, ...props }: AnchorProps) {
  if (typeof href === "string" && href.startsWith("#")) {
    return (
      <a {...props} href={href}>
        {children}
      </a>
    )
  }
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

const MARKDOWN_COMPONENTS: MarkdownComponents = {
  pre: CodeBlockPre,
  a: ExternalAnchor,
}

export interface MarkdownContentProps {
  children: string
  className?: string
  /** 流式渲染传 "streaming"，历史静态内容默认 "static"。 */
  mode?: "streaming" | "static"
  /** 会话 id；保留给聊天组件统一透传上下文。 */
  sessionId?: string
}

/**
 * SDK 版 Markdown 渲染：附带代码块复制按钮；相比第一方版本去掉了
 * mermaid、外链确认弹窗与文件预览。
 */
export function MarkdownContent({ children, className, mode, sessionId }: MarkdownContentProps) {
  const resolvedChildren = useMemo(() => {
    return normalizeAdjacentUrlFormatting(stripSystemReminders(children))
  }, [children])

  return (
    <MarkdownRenderer
      // 换会话要重新起播放状态，跟原来 Streamdown 版本一样靠 key 强制重建。
      key={sessionId ?? "no-session"}
      className={cn("blade-chat-markdown break-words", className)}
      mode={mode ?? "static"}
      components={MARKDOWN_COMPONENTS}
      sessionId={sessionId}
    >
      {resolvedChildren}
    </MarkdownRenderer>
  )
}
