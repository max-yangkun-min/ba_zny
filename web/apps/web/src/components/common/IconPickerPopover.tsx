import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { cn } from "@blade-hq/ui/lib/utils"
import { Sparkles } from "lucide-react"
import { useState } from "react"
import { AGENT_ICON_OPTIONS, type AgentIconOption } from "@/lib/agent-icons"

interface IconPickerPopoverProps {
  /** 选中的图标名（见 lib/agent-icons.ts）；空串表示「无图标」。 */
  value: string
  onChange: (value: string) => void
  options?: AgentIconOption[]
  /** 网格第一格给「无图标」，选中后 value 为空串。 */
  allowNone?: boolean
  triggerClassName?: string
}

/**
 * 按名字选图标的网格弹层：智能体配置与首页常用语共用一份。
 * 选中即关闭；Esc、点外部关闭，关闭后焦点回到触发按钮。
 */
export function IconPickerPopover({
  value,
  onChange,
  options = AGENT_ICON_OPTIONS,
  allowNone = false,
  triggerClassName,
}: IconPickerPopoverProps) {
  const [open, setOpen] = useState(false)
  const selected = options.find((item) => item.value === value)
  const SelectedIcon = selected?.icon ?? Sparkles

  const pick = (next: string) => {
    onChange(next)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="选择图标"
          className={cn(
            "inline-flex h-10 w-12 items-center justify-center rounded-lg border border-border bg-muted text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring",
            triggerClassName,
          )}
        >
          {value || !allowNone ? (
            <SelectedIcon size={16} aria-hidden="true" />
          ) : (
            <span className="text-[10px] text-muted-foreground">无</span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="grid w-[220px] grid-cols-5 gap-2 rounded-lg border border-border bg-background p-2.5 shadow-lg ring-0"
      >
        {allowNone ? (
          <button
            type="button"
            title="无图标"
            aria-label="无图标"
            className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-muted-foreground hover:bg-accent"
            onClick={() => pick("")}
          >
            ×
          </button>
        ) : null}
        {options.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.value}
              type="button"
              title={item.label}
              aria-label={item.label}
              aria-pressed={item.value === value}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-muted-foreground hover:bg-accent"
              onClick={() => pick(item.value)}
            >
              <Icon size={14} aria-hidden="true" />
            </button>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}
