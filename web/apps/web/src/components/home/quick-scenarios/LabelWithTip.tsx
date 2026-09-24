import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@blade-hq/ui/composites/tooltip"
import { BadgeHelp } from "lucide-react"

export function LabelWithTip({ htmlFor, label, tip }: { htmlFor: string; label: string; tip: string }) {
  return (
    <div className="flex items-center gap-1">
      <label htmlFor={htmlFor} className="text-sm text-muted-foreground">
        {label}
      </label>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="group inline-flex">
              <BadgeHelp
                size={14}
                className="text-muted-foreground opacity-80 transition-opacity group-hover:opacity-100"
                aria-label="字段说明"
              />
            </span>
          </TooltipTrigger>
          {/* 保持原来的浅色说明卡外观：浅底、细边框、浮层阴影；[&_svg]:hidden 隐藏默认的深色箭头 */}
          <TooltipContent
            side="bottom"
            sideOffset={6}
            className="w-56 max-w-56 rounded-md border border-border bg-background px-2 py-1 text-[11px] leading-4 text-foreground shadow-[var(--swf-shadow-overlay)] [&_svg]:hidden"
          >
            {tip}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  )
}
