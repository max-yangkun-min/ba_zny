import { useAgentAppearance } from "@/agent/api/public-config"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"

// 接管前的确认框：agent 这一轮还在跑时才弹（见 BrowserMirror 的 requestTakeover）。
// 遮罩与弹窗外观沿用迁移前的样式：更深的遮罩 + 轻微模糊、z-[80]/z-[81] 压在面板之上。
export function TakeoverConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const { productName } = useAgentAppearance()
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        overlayClassName="z-[80] bg-black/35 backdrop-blur-[1px] supports-backdrop-filter:backdrop-blur-[1px] duration-150"
        className="z-[81] block w-[calc(100%_-_2rem)] max-w-sm rounded-[12px] border border-border bg-background p-6 text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 duration-150 focus:outline-none data-[size=default]:max-w-sm data-[size=default]:sm:max-w-sm"
      >
        <AlertDialogTitle className="text-lg font-semibold text-foreground">
          {productName} 正在操作浏览器
        </AlertDialogTitle>
        <AlertDialogDescription className="mt-3 text-sm leading-6 text-wrap text-muted-foreground md:text-wrap">
          现在接管不会打断它正在执行的这一步，但会挡住它接下来的操作。确定要接管浏览器吗？
        </AlertDialogDescription>
        <div className="mt-6 flex justify-end gap-2">
          <AlertDialogCancel
            variant="ghost"
            className="h-9 rounded-[8px] border-border px-4 text-sm font-semibold hover:bg-accent dark:hover:bg-accent"
          >
            取消
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="h-9 rounded-[8px] px-4 text-sm font-semibold hover:bg-primary"
          >
            确定接管
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
