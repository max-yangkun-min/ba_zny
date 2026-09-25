import { MOBILE_SHEET_OVERLAY_CLASS } from "@/components/mobile/mobile-sheet"
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { X } from "lucide-react"
import type { ReactNode } from "react"

/**
 * 手机宽度下协同空间的抽屉：房间列表从左边拉出，成员与文件从右边拉出，公屏铺满全屏。
 * 外观沿用聊天页的手机抽屉（MobileSessionDrawer / MobileFileDrawer / MobileFilePreview）。
 */
const SIDE_CLASS = {
  left: "max-w-[320px] bg-card shadow-[var(--swf-shadow-overlay)] data-[side=left]:w-[84vw] data-[side=left]:sm:max-w-[320px]",
  // 成员行、文件行操作条的渐变面按页面背景画（hover-row），抽屉用同一底色才接得上
  right: "max-w-[360px] bg-background shadow-[var(--swf-shadow-overlay)] data-[side=right]:w-[84vw] data-[side=right]:sm:max-w-[360px]",
  full: "inset-0 bg-background shadow-none data-[side=bottom]:h-full data-[side=bottom]:border-t-0",
} as const

export function MobileRoomSheet({
  open,
  onOpenChange,
  side,
  title,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  side: keyof typeof SIDE_CLASS
  title: string
  children: ReactNode
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        overlayClassName={MOBILE_SHEET_OVERLAY_CLASS}
        side={side === "full" ? "bottom" : side}
        showCloseButton={false}
        className={`gap-0 border-border text-base text-foreground ${SIDE_CLASS[side]}`}
        style={{
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
        }}
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <div className="flex shrink-0 items-center justify-between border-b border-border pl-3 pr-1">
          <span className="text-sm font-medium text-foreground">{title}</span>
          <SheetClose
            aria-label="关闭"
            className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
          >
            <X size={18} />
          </SheetClose>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </SheetContent>
    </Sheet>
  )
}
