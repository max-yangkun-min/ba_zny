import { Check, Copy, ExternalLink, Monitor, X } from "lucide-react"
import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { copyToClipboard } from "../../lib/utils"

interface Props {
  isOpen: boolean
  onClose: () => void
  onConfirm: () => void
  url: string
  /** 在会话的沙盒浏览器（「浏览器」面板）中打开链接；不传则不显示该按钮 */
  onOpenInternal?: () => void | Promise<void>
}

export function ExternalLinkDialog({ isOpen, onClose, onConfirm, url, onOpenInternal }: Props) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [isOpen, onClose])

  useEffect(() => {
    if (!isOpen) setCopied(false)
  }, [isOpen])

  if (!isOpen) return null

  const handleCopy = async () => {
    const ok = await copyToClipboard(url)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose()
      }}
      // biome-ignore lint/a11y/useSemanticElements: 外层 div 作为可点击关闭的 backdrop
      role="dialog"
      aria-modal="true"
      aria-labelledby="external-link-dialog-title"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div className="flex items-center gap-2">
            <ExternalLink size={20} className="text-[hsl(var(--foreground))]" />
            <h3
              id="external-link-dialog-title"
              className="text-lg font-semibold text-[hsl(var(--foreground))]"
            >
              打开外部链接？
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="关闭"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={14} />
          </button>
        </div>
        <div className="px-5 pt-2 pb-4">
          <p className="text-sm text-[hsl(var(--muted-foreground))]">即将访问外部网站：</p>
          <div className="mt-3 break-all rounded-md bg-[hsl(var(--muted))] p-3 font-mono text-sm text-[hsl(var(--foreground))]">
            {url}
          </div>
        </div>
        <div className="flex justify-end gap-2 px-5 pb-5">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-sm font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? "已复制" : "复制链接"}</span>
          </button>
          {onOpenInternal && (
            <button
              type="button"
              onClick={() => {
                void onOpenInternal()
                onClose()
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-sm font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              <Monitor size={14} />
              <span>在浏览器中打开</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onConfirm()
              onClose()
            }}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            <ExternalLink size={14} />
            <span>打开链接</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
