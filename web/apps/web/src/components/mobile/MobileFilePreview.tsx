import { useSessionStore, useUiStore } from "@/agent"
import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { HtmlPreview } from "@/components/preview/HtmlPreview"
import { PreviewLoading } from "@/components/preview/PreviewLoading"
import { LazyMonacoCodeView } from "@/components/preview/preview-loaders"
import { ReadOnlyPreview } from "@/components/preview/ReadOnlyPreview"
import { X } from "lucide-react"
import { Suspense, useEffect } from "react"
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
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex flex-col bg-[hsl(var(--background))] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0"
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
                其余类型（图片/PDF/Markdown 渲染等）走 ReadOnlyPreview。

                Monaco 只能按需加载：静态 import 会把它（含语言 worker）拉进入口的
                静态依赖图，桌面端访问聊天页也会白下载几 MB。标题栏和关闭按钮留在
                外面，等待期间不出现空白主体。 */}
            <ChunkErrorBoundary label="预览">
              <Suspense fallback={<PreviewLoading />}>
              {active.type === "file" ? (
                <LazyMonacoCodeView
                  content={active.content}
                  filePath={active.title || active.key || "file.txt"}
                  placeholder="文件为空"
                />
              ) : active.type === "html" ? (
                // 只有带显式 servePath 的会话 HTML 才通过 /serve/ 解析同级资源；
                // 流式项目预览没有落盘路径，继续使用 srcDoc 中的内存内容。
                <div className="h-full overflow-auto">
                  <HtmlPreview
                    content={active.content}
                    filePath={active.servePath}
                    fileKey={active.key}
                    title={active.title}
                  />
                </div>
              ) : (
                <ReadOnlyPreview target={active} sessionId={activeSessionId ?? undefined} />
              )}
              </Suspense>
            </ChunkErrorBoundary>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
