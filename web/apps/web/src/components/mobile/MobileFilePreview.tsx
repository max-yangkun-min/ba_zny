import { useSessionStore, useUiStore } from "@/agent"
import { HtmlPreview } from "@/components/preview/HtmlPreview"
import { MonacoCodeView } from "@/components/preview/MonacoCodeView"
import { ReadOnlyPreview } from "@/components/preview/ReadOnlyPreview"
import { X } from "lucide-react"
import { useEffect } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"

interface MobileFilePreviewProps {
  /** 关闭预览时的回调；缺省仅关闭预览。聊天页传入"关闭并打开文件树"。 */
  onClose?: () => void
}

export function MobileFilePreview({ onClose }: MobileFilePreviewProps = {}) {
  const open = useUiStore((state) => state.mobilePreviewOpen)
  const setOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const active = activeIndex >= 0 ? artifacts[activeIndex] : undefined

  // 挂载时清掉可能从别处（如 solution 会话里点文件卡的 matchMedia 分支）泄漏的悬空标志，
  // 避免进入移动聊天页时凭旧标志误弹全屏预览。正常流程下用户点击才置 true，不受影响。
  useEffect(() => {
    setOpen(false)
  }, [setOpen])

  const handleClose = () => {
    if (onClose) {
      onClose()
    } else {
      setOpen(false)
    }
  }

  if (!open || !active) return null

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex flex-col bg-[hsl(var(--background))]"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-2 py-1">
            <div className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-[hsl(var(--foreground))]">
              {active.title ?? "文件"}
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
            >
              <X size={18} />
            </DialogPrimitive.Close>
          </div>
          <DialogPrimitive.Title className="sr-only">{active.title ?? "文件预览"}</DialogPrimitive.Title>
          <div className="min-h-0 flex-1">
            {/* 代码/文本文件用只读 Monaco（VSCode 观感：行号、缩进线、等宽字体）；
                其余类型（图片/PDF/Markdown 渲染等）走 ReadOnlyPreview。 */}
            {active.type === "file" ? (
              <MonacoCodeView
                content={active.content}
                filePath={active.title || active.key || "file.txt"}
                placeholder="文件为空"
              />
            ) : active.type === "html" ? (
              // 直接用 HtmlPreview 并传入 filePath：让引用 ./style.css、images/x.png 等同级资源的
              // 会话 HTML 通过 /serve/ 路径解析（ReadOnlyPreview 的 html 分支不传 filePath，会退化成
              // srcDoc、同级资源解析到 Blade 页面而失效）。移动端本就带活跃会话，filePath 即会话文件路径。
              <div className="h-full overflow-auto">
                <HtmlPreview content={active.content} filePath={active.key} title={active.title} />
              </div>
            ) : (
              <ReadOnlyPreview target={active} sessionId={activeSessionId ?? undefined} />
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
