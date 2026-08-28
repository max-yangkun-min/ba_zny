import { FolderGit2, MessageSquare, Plug } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import { ComputerPickerPanel } from "./ComputerPickerPanel"

const COMING_SOON: Array<{
  icon: typeof FolderGit2
  label: string
  hint?: string
}> = [
  { icon: FolderGit2, label: "连接代码仓库", hint: "GitHub / GitLab / Gitea" },
  { icon: MessageSquare, label: "连接飞书" },
]

/**
 * 输入框工具条的「连接」入口。
 *
 * 实现上刻意只用 `agent/` 内部依赖（Radix 原语 + 相对路径 import）：这一层同时被
 * `apps/web` 和 `browser-extension` 消费，后者的 `#blade-agent-ui` 别名只映射到
 * `src/agent/`，反向依赖 `@/components/` 会让扩展编译不过。
 *
 * 手机端整个入口隐藏（`hidden md:block`，断点与 `useIsMobile` 的 767px 对齐）。
 */
export function ConnectButton({
  sessionId,
  open,
  onOpenChange,
}: {
  sessionId: string | null
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  return (
    <div className="hidden md:block">
      <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label="连接"
            title="连接"
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
          >
            <Plug size={14} />
          </button>
        </PopoverPrimitive.Trigger>

        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            side="top"
            align="start"
            sideOffset={8}
            className="z-50 w-[min(340px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            <div className="px-3 pt-1 pb-1 text-[10px] text-[hsl(var(--muted-foreground))]">
              我的电脑
            </div>
            <ComputerPickerPanel sessionId={sessionId} />

            <div className="mt-1 border-[hsl(var(--border))] border-t px-3 pt-2 pb-1 text-[10px] text-[hsl(var(--muted-foreground))]">
              即将支持
            </div>

            {COMING_SOON.map(({ icon: Icon, label, hint }) => (
              <div
                key={label}
                className="flex w-full cursor-default items-center gap-2 px-3 py-2 text-left opacity-60"
              >
                <Icon size={14} className="shrink-0" />
                <span className="flex-1 truncate">
                  {label}
                  {hint ? (
                    <span className="ml-1 text-[10px] text-[hsl(var(--muted-foreground))]">{hint}</span>
                  ) : null}
                </span>
                <span className="shrink-0 rounded border border-[hsl(var(--border))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                  敬请期待
                </span>
              </div>
            ))}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </div>
  )
}
