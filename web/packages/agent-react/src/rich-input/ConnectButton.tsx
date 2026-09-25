import { Plug } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import { useState } from "react"
import { useRichInputServices } from "../chat/runtime/input-services"
import { ConnectorPanel } from "../components/ConnectorPanel"
import { type PluginConnectorSelection, selectionFromItem, triggerSummary } from "../components/connector-panel-types"
import type { PluginConnectorItem } from "../components/plugin-connector"
import { PluginTriggerStack } from "../components/PluginTriggerStack"
import { useBladeClient } from "../context"
import { invalidateSlashSuggestions } from "./lib/skill-suggestions"
import { useSessionDataInvalidation } from "./services"

/**
 * 输入框工具条的「连接器」入口。
 *
 * 一处入口、一个面板：电脑 / 插件 / 外部账号分区，底部是添加与管理。插件列表与
 * 启用判定来自 `@blade-hq/agent-react` 的共享组件，内置 Web 不各写一份。
 *
 * 需要宿主能力的动作（打开设置、跳市场与技能页）一律走回调。
 *
 * 手机端不再隐藏：窄屏下面板宽度受视口约束，入口本身照常可用。
 */
export function ConnectButton({
  sessionId,
  open,
  onOpenChange,
  pendingPlugins,
  onPendingPluginsChange,
  pendingPluginsDisabledReason,
  pendingComputers,
  onPendingComputersChange,
  onPluginsChanged,
}: {
  sessionId: string | null
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 首页待选插件：只记下本次输入的待选，不激活任何东西。 */
  pendingPlugins?: PluginConnectorSelection[]
  onPendingPluginsChange?: (next: PluginConnectorSelection[]) => void
  pendingPluginsDisabledReason?: string | null
  /** 首页待选电脑：待会话创建后再通过会话接口提交。 */
  pendingComputers?: string[]
  onPendingComputersChange?: (ids: string[]) => void
  onPluginsChanged?: () => void
}) {
  const client = useBladeClient()
  const { ConnectorComputerSection, ConnectorAccountsSection } = useRichInputServices()
  const invalidation = useSessionDataInvalidation()
  // 宿主不传 open/onOpenChange 时也要能自己开合：面板里的「连接电脑」「添加连接器」
  // 都要求先收起弹层，只转发给宿主的话，未受控的接入方点完会留下一个悬在设置弹窗
  // 上面的面板。
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  // 触发器要显示「选了哪几个、几个」。会话内的启用状态只有面板知道，所以这里收下
  // 面板的汇报；面板收起后（它在关闭动画结束时卸载）这份结果继续留着。
  const [selectedItems, setSelectedItems] = useState<PluginConnectorItem[]>([])
  // 首页的待选是宿主持有的草稿，不必等面板汇报：第一眼（还没打开过面板）就要能看到
  // 自己选了什么。会话内的启用状态只有面板知道，用它的汇报。
  const triggerItems: PluginConnectorSelection[] =
    sessionId === null ? pendingPlugins ?? [] : selectedItems.map(selectionFromItem)
  const summary = triggerSummary(triggerItems)
  // 输入框工具条上这三个入口（「+」「连接器」「已安装 N 个技能」）是同一套观感：
  // h-9、rounded-full、1px `--border` 描边、无底色（露出输入卡的白底）——基准是
  // 左边的「+」。连接器只在选中后变宽（头像摆得下），高与描边始终一致。
  const triggerCls =
    summary.total === 0
      ? "w-9 p-0 text-[hsl(var(--muted-foreground))]"
      : summary.total === 1
        ? "w-9 p-0"
        : "px-1"
  const selectedLabels = (sessionId === null
    ? (pendingPlugins ?? []).map((item) => item.displayName?.trim() || item.name)
    : selectedItems.map((item) => item.display_name?.trim() || item.name))

  return (
    <PopoverPrimitive.Root open={isOpen} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={summary.total > 0 ? `连接器：已选 ${summary.total} 个插件` : "连接器"}
          title={selectedLabels.length > 0 ? `连接器：${selectedLabels.join("、")}` : "连接器"}
          className={`flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[hsl(var(--border))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] ${triggerCls}`}
        >
          {/* 未选中是一个通用连接器图标；选中后交给共享的头像堆叠（前三枚 +
              `+N`），没有图标的插件用显示名首字占一枚圆——入口上就能看出选过什么，
              不用每次开面板确认。 */}
          {summary.total === 0 ? (
            <Plug size={14} aria-hidden="true" />
          ) : (
            <PluginTriggerStack client={client} sessionId={sessionId} summary={summary} />
          )}
        </button>
      </PopoverPrimitive.Trigger>

      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="top"
          align="start"
          sideOffset={8}
          className="z-50 w-[min(320px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
        >
          <div className="max-h-[min(70vh,32rem)] overflow-y-auto">
            <ConnectorPanel
              client={client}
              sessionId={sessionId}
              pendingPlugins={pendingPlugins}
              onPendingPluginsChange={onPendingPluginsChange}
              pendingDisabledReason={pendingPluginsDisabledReason}
              onPluginsChanged={() => {
                // 插件开关会改变「本次已加载技能」：技能菜单、技能状态都要重新取
                if (sessionId) {
                  invalidateSlashSuggestions(client, sessionId)
                  invalidation.pluginsChanged(sessionId)
                }
                onPluginsChanged?.()
              }}
              onSelectedChange={setSelectedItems}
              // 电脑清单要配上「怎么连接一台新电脑」（打开设置）才是完整动作，外部账号要跳宿主
              // 页面：这两个分区由宿主提供，没提供（浏览器扩展、第三方接入方）就整块不渲染
              renderComputerSection={ConnectorComputerSection ? (query) => (
                <ConnectorComputerSection
                  sessionId={sessionId}
                  query={query}
                  pendingSelection={pendingComputers}
                  onPendingSelectionChange={onPendingComputersChange}
                  closePanel={() => setOpen(false)}
                />
              ) : undefined}
              renderExternalAccounts={ConnectorAccountsSection ? (query) => (
                <ConnectorAccountsSection query={query} closePanel={() => setOpen(false)} />
              ) : undefined}
            />
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}

