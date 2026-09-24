import { Button } from "@blade-hq/ui/composites/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Bot, ChevronsUpDown, Loader2, Monitor, RefreshCw } from "lucide-react"
import { Fragment } from "react"
import type { DaemonInstance } from "./runtime-shared"

/**
 * 「当前默认电脑及运行」卡片右上角的切换入口。
 *
 * 电脑和智能体是一次选择的两个层级：选中的是「哪台电脑上的哪个智能体」，
 * 所以放同一个菜单里，用电脑名分组，选项直接是可用的智能体。这也是为什么
 * 下方的电脑列表不再重复列一遍智能体——同一件事只在一个地方做。
 *
 * 「检测智能体」也在这里，按电脑一台一条：检测的结果就是这张列表本身，
 * 放在别处等于让用户先去另一个地方刷新、再回来选。
 *
 * 按钮刻意做得很轻：绝对定位在卡片角上，平时半透明，悬停、聚焦或菜单展开时才实。
 */
export function DefaultRuntimePicker({
  instances,
  platformVersion,
  value,
  onChange,
  onDetectAgents,
  detectingDaemonId,
}: {
  instances: DaemonInstance[]
  platformVersion: string
  value: string
  onChange: (value: string) => void
  onDetectAgents: (daemonId: string) => void
  detectingDaemonId: string | null
}) {
  // This menu lives inside the settings Dialog. Keeping it non-modal prevents
  // Radix from aria-hiding the Dialog content while the portaled menu owns focus.
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title="切换电脑和智能体"
          aria-label="切换电脑和智能体"
          className="absolute right-1.5 top-1.5 rounded-md p-1 text-muted-foreground opacity-25 transition-opacity hover:bg-accent hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <ChevronsUpDown size={12} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <Monitor size={12} className="shrink-0" />
            <span className="truncate">云电脑沙盒</span>
          </DropdownMenuLabel>
          <DropdownMenuRadioItem value="sandbox">
            <Bot size={14} className="shrink-0" />
            <span className="truncate">BladeAgent</span>
            <span className="ml-auto shrink-0 truncate text-[10px] text-muted-foreground">
              {platformVersion}
            </span>
          </DropdownMenuRadioItem>
          {instances.map((instance) => (
            <Fragment key={instance.id}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="flex items-center gap-1.5">
                <Monitor size={12} className="shrink-0" />
                <span className="truncate">{instance.label}</span>
                {!instance.online ? (
                  <span className="ml-auto shrink-0 text-[10px]">离线</span>
                ) : null}
              </DropdownMenuLabel>
              <DropdownMenuRadioItem value={instance.id} disabled={!instance.online}>
                <Bot size={14} className="shrink-0" />
                <span className="truncate">BladeAgent</span>
                <span className="ml-auto shrink-0 truncate text-[10px] text-muted-foreground">
                  {platformVersion}
                </span>
              </DropdownMenuRadioItem>
              {(instance.agent_runtimes ?? []).map((runtime) => (
                <DropdownMenuRadioItem
                  key={`native:${instance.id}:${runtime.id}`}
                  value={`native:${instance.id}:${runtime.id}`}
                  disabled={!instance.online || runtime.status !== "ready"}
                >
                  <Bot size={14} className="shrink-0" />
                  <span className="truncate">{runtime.display_name || runtime.provider}</span>
                  <span className="ml-auto shrink-0 truncate text-[10px] text-muted-foreground">
                    {runtime.status === "ready" ? runtime.version || "" : "不可用"}
                  </span>
                </DropdownMenuRadioItem>
              ))}
              <DropdownMenuItem
                disabled={!instance.online || detectingDaemonId !== null}
                // preventDefault 让菜单留在原地：检测完这一组就地多出几条，
                // 关掉再打开一次才看得见结果的话，这个按钮就白放在这里了。
                onSelect={(event) => {
                  event.preventDefault()
                  onDetectAgents(instance.id)
                }}
                title={instance.online ? "重新加载用户 shell 环境并检测智能体" : "电脑离线时无法检测"}
                className="text-xs text-muted-foreground"
              >
                {detectingDaemonId === instance.id ? (
                  <Loader2 size={13} className="shrink-0 animate-spin" />
                ) : (
                  <RefreshCw size={13} className="shrink-0" />
                )}
                检测智能体
              </DropdownMenuItem>
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
