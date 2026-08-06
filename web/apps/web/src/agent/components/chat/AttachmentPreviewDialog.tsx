import { Download, X } from "lucide-react"
import { useEffect } from "react"
import { createPortal } from "react-dom"
import { useQuery } from "@tanstack/react-query"
import { MarkdownContent } from "../markdown/MarkdownContent"

/**
 * R6：用户上传的附件（文本 / 未知类型）预览弹窗。
 *
 * 图片走独立的 ImageLightbox；本组件处理：
 * - .md → markdown 渲染
 * - .json / .txt / .yaml / .yml / 其他文本 → 纯文本等宽展示
 * - 不可在浏览器内渲染的类型 → 下载链接兜底
 *
 * 无 URL 时兜底为只显示文件名 + 下载入口。
 */

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  filename: string
  /**
   * 由调用方用 `getAuthedUrl()` 构造的完整 URL（baseUrl + 路径 + ?token=…）。
   * 内部 fetch 直接用原串，**不**再走 `apiFetchText` —— 否则会二次拼 baseUrl，
   * 在独立前后端部署时会得到形如 `http://api.xxxhttp://api.xxx/…` 的非法 URL。
   * token 靠 query 字符串携带，因此也不需要再挂 Authorization header。
   */
  url: string | null
  /** text-like 视为"可文本预览"；其他只显示下载按钮。 */
  mode: "markdown" | "text" | "default"
}

export function AttachmentPreviewDialog({ open, onOpenChange, filename, url, mode }: Props) {
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false)
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [open, onOpenChange])

  const { data: content, error } = useQuery({
    queryKey: ["attachment-preview", url, mode],
    queryFn: async ({ signal }) => {
      if (!url) return null
      const res = await fetch(url, {
        signal,
        credentials: "include",
      })
      if (!res.ok) {
        const body = await res.text().catch(() => "")
        throw new Error(`加载失败（HTTP ${res.status}）${body ? `：${body.slice(0, 200)}` : ""}`)
      }
      return res.text()
    },
    enabled: open && url != null && (mode === "markdown" || mode === "text"),
    staleTime: 60_000,
  })

  if (!open) return null

  const body = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => onOpenChange(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") onOpenChange(false)
      }}
      // biome-ignore lint/a11y/useSemanticElements: 原生 <dialog> 需要 showModal() + 内置 backdrop，本组件用外层 div 充当点击关闭的 backdrop，不走 modal API。
      role="dialog"
      aria-modal="true"
      aria-labelledby="attachment-preview-title"
    >
      <div
        className="max-h-[90vh] w-full max-w-3xl overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <h3 id="attachment-preview-title" className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
            {filename}
          </h3>
          <div className="flex items-center gap-1">
            {url && (
              <a
                href={url}
                download={filename}
                target="_blank"
                rel="noopener noreferrer"
                title="下载"
                className="flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              >
                <Download size={14} />
              </a>
            )}
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              title="关闭"
              className="flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="max-h-[calc(90vh-56px)] overflow-auto px-4 py-3 text-sm text-[hsl(var(--foreground))]">
          {renderContent({ mode, url, content, error })}
        </div>
      </div>
    </div>
  )

  return createPortal(body, document.body)
}

function renderContent({
  mode,
  url,
  content,
  error,
}: {
  mode: "markdown" | "text" | "default"
  url: string | null
  content: string | null | undefined
  error: unknown
}) {
  if (!url) {
    return <p className="text-[hsl(var(--muted-foreground))]">此附件暂无可用预览地址。</p>
  }
  if (mode === "default") {
    return (
      <p className="text-[hsl(var(--muted-foreground))]">
        此类型暂不支持内嵌预览。请点击右上角
        <span className="mx-1 font-medium text-[hsl(var(--foreground))]">下载</span>
        按钮查看。
      </p>
    )
  }
  if (error) {
    return <p className="text-[hsl(var(--destructive))]">加载失败：{String((error as Error)?.message ?? error)}</p>
  }
  if (content == null) {
    return <p className="text-[hsl(var(--muted-foreground))]">加载中…</p>
  }
  if (mode === "markdown") {
    return (
      <MarkdownContent className="prose prose-sm prose-invert max-w-none">{content}</MarkdownContent>
    )
  }
  return (
    <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed">{content}</pre>
  )
}
