import { InputActionSubmenu } from "./InputActionSubmenu"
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
  excludedComputers,
  onExcludedComputersChange,
  pendingPhones,
  onPendingPhonesChange,
  onPluginsChanged,
  variant = "icon",
}: {
  sessionId: string | null
  /** Menu row for a parent composer action menu; default toolbar icon is unchanged. */
  variant?: "icon" | "submenu"
  open?: boolean
  onOpenChange?: (open: boolean) => void
  pendingPlugins?: PluginConnectorSelection[]
  onPendingPluginsChange?: (next: PluginConnectorSelection[]) => void
  pendingPluginsDisabledReason?: string | null
  excludedComputers?: string[]
  onExcludedComputersChange?: (ids: string[]) => void
  pendingPhones?: string[]
  onPendingPhonesChange?: (ids: string[]) => void
  onPluginsChanged?: () => void
}) {
  const client = useBladeClient()
  const { ConnectorComputerSection, ConnectorPhoneSection, ConnectorAccountsSection, connectorSections } = useRichInputServices()
  const invalidation = useSessionDataInvalidation()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const [selectedItems, setSelectedItems] = useState<PluginConnectorItem[]>([])
  const triggerItems: PluginConnectorSelection[] =
    sessionId === null ? pendingPlugins ?? [] : selectedItems.map(selectionFromItem)
  const summary = triggerSummary(triggerItems)
  const triggerCls =
    summary.total === 0
      ? "w-9 p-0 text-[hsl(var(--muted-foreground))]"
      : summary.total === 1
        ? "w-9 p-0"
        : "px-1"
  const selectedLabels = (sessionId === null
    ? (pendingPlugins ?? []).map((item) => item.displayName?.trim() || item.name)
    : selectedItems.map((item) => item.display_name?.trim() || item.name))

  const panel = (
    <ConnectorPanel
      client={client}
      visibleSections={connectorSections}
      sessionId={sessionId}
      pendingPlugins={pendingPlugins}
      onPendingPluginsChange={onPendingPluginsChange}
      pendingDisabledReason={pendingPluginsDisabledReason}
      onPluginsChanged={() => {
        if (sessionId) {
          invalidateSlashSuggestions(client, sessionId)
          invalidation.pluginsChanged(sessionId)
        }
        onPluginsChanged?.()
      }}
      onSelectedChange={setSelectedItems}
      renderComputerSection={ConnectorComputerSection ? (query) => (
        <ConnectorComputerSection
          sessionId={sessionId}
          query={query}
          excludedSelection={excludedComputers}
          onExcludedSelectionChange={onExcludedComputersChange}
          closePanel={() => setOpen(false)}
        />
      ) : undefined}
      renderPhoneSection={ConnectorPhoneSection ? (query) => (
        <ConnectorPhoneSection
          sessionId={sessionId}
          query={query}
          pendingSelection={pendingPhones}
          onPendingSelectionChange={onPendingPhonesChange}
          closePanel={() => setOpen(false)}
        />
      ) : undefined}
      renderExternalAccounts={ConnectorAccountsSection ? (query) => (
        <ConnectorAccountsSection query={query} closePanel={() => setOpen(false)} />
      ) : undefined}
    />
  )

  if (variant === "submenu") {
    return (
      <InputActionSubmenu
        label={summary.total ? `连接器 · 已选 ${summary.total}` : "连接器"}
        icon={<Plug size={16} aria-hidden="true" />}
        open={isOpen}
        onOpenChange={setOpen}
      >
        {panel}
      </InputActionSubmenu>
    )
  }

  return (
    <PopoverPrimitive.Root open={isOpen} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={summary.total > 0 ? `连接器：已选 ${summary.total} 个插件` : "连接器"}
          title={selectedLabels.length > 0 ? `连接器：${selectedLabels.join("、")}` : "连接器"}
          className={`flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[hsl(var(--border))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] ${triggerCls}`}
        >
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
            {panel}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}

