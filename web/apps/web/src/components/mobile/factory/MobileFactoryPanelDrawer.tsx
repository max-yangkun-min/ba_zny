import { Sheet, SheetClose, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { OverlayRootProvider } from "@blade-hq/ui/lib/overlay-container"
import { X } from "lucide-react"
import { type ReactNode, useState } from "react"

interface MobileFactoryPanelDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  side: "left" | "right"
  title: string
  showHeader?: boolean
  children: ReactNode
}

export function MobileFactoryPanelDrawer({
  open,
  onOpenChange,
  side,
  title,
  showHeader = true,
  children,
}: MobileFactoryPanelDrawerProps) {
  // 右侧「项目内容」抽屉里再打开的模态（如看板任务弹窗）挂到抽屉内部：抽屉带 transform
  // （translate-x-0，原手写抽屉同样如此），fixed 定位的弹窗就铺满抽屉而不是整个视口，
  // 同时仍在 `.factory-mobile-panel` 下，吃到移动端的紧凑样式。左侧抽屉是侧栏，它的搜索、
  // 删除确认要照常铺满视口，不挂。
  const [overlayRoot, setOverlayRoot] = useState<HTMLDivElement | null>(null)
  // CLI 生成的 Sheet 宽度、上限都挂在 data-[side=…] 变体上，覆盖时必须用同一个变体
  const widthClass =
    side === "left"
      ? "data-[side=left]:w-[min(84vw,320px)] data-[side=left]:sm:max-w-none data-[side=left]:border-r-0"
      : "data-[side=right]:w-[min(96vw,520px)] data-[side=right]:sm:max-w-none data-[side=right]:border-l-0"

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={side}
        showCloseButton={false}
        aria-describedby={undefined}
        // 保持原抽屉的压暗程度与过渡时长（组件默认遮罩只有 10% 黑）
        overlayClassName="bg-black/40 backdrop-blur-sm duration-(--motion-duration-slow)"
        className={`${widthClass} translate-x-0 gap-0 overflow-hidden border-0 bg-background p-0 text-[length:inherit] text-foreground shadow-[var(--swf-shadow-overlay)] duration-(--motion-duration-slow)`}
        style={{
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
        }}
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        {showHeader ? (
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3">
            <span className="text-sm font-semibold text-foreground">{title}</span>
            <SheetClose
              aria-label={`关闭${title}`}
              className="grid h-11 w-11 place-items-center rounded-[8px] text-muted-foreground"
            >
              <X size={18} />
            </SheetClose>
          </div>
        ) : null}
        <div
          ref={setOverlayRoot}
          className={`min-h-0 flex-1 overflow-hidden [&>aside]:w-full ${
            side === "right" ? "factory-mobile-panel" : ""
          }`}
        >
          {side === "right" ? (
            <OverlayRootProvider value={overlayRoot}>{children}</OverlayRootProvider>
          ) : (
            children
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
