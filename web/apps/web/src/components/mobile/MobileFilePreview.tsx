import { useSessionStore, useUiStore } from "@/agent"
import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { PreviewLoading } from "@/components/preview/PreviewLoading"
import { LazyMonacoCodeView } from "@/components/preview/preview-loaders"
import { ReadOnlyPreview } from "@/components/preview/ReadOnlyPreview"
import { X } from "lucide-react"
import { Suspense, useEffect } from "react"
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { MOBILE_SHEET_OVERLAY_CLASS } from "./mobile-sheet"

interface MobileFilePreviewProps {
  onClose?: () => void
}

export function MobileFilePreview({ onClose }: MobileFilePreviewProps = {}) {
  const open = useUiStore((state) => state.mobilePreviewOpen)
  const setOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const active = activeIndex >= 0 ? artifacts[activeIndex] : undefined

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
    <Sheet open={open} onOpenChange={(next) => !next && handleClose()}>
      <SheetContent
        overlayClassName={MOBILE_SHEET_OVERLAY_CLASS}
        side="bottom"
        showCloseButton={false}
        className="inset-0 gap-0 bg-background text-base text-foreground shadow-none data-[side=bottom]:h-full data-[side=bottom]:border-t-0"
        style={{
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
        }}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
          <div className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-foreground">
            {active.title ?? "文件"}
          </div>
          <SheetClose
            aria-label="关闭"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted-foreground"
          >
            <X size={18} />
          </SheetClose>
        </div>
        <SheetTitle className="sr-only">{active.title ?? "文件预览"}</SheetTitle>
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
            ) : (
              <ReadOnlyPreview target={active} sessionId={activeSessionId ?? undefined} />
            )}
            </Suspense>
          </ChunkErrorBoundary>
        </div>
      </SheetContent>
    </Sheet>
  )
}
