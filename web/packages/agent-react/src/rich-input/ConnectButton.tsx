import { usePortalContainer } from "@blade-hq/ui/lib/overlay-container"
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

const useNoManageConnectors = () => undefined

/** Shared connector entry for the composer and SDK hosts. */
export function ConnectButton({
  sessionId,
  open,
  onOpenChange,
  pendingPlugins,
  onPendingPluginsChange,
  pendingPluginsDisabledReason,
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
  onPluginsChanged?: () => void
}) {
  const portalContainer = usePortalContainer()
  const client = useBladeClient()
  const { useManageConnectors = useNoManageConnectors } = useRichInputServices()
  const onManageConnectors = useManageConnectors()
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
      onManageConnectors={onManageConnectors ? () => {
        setOpen(false)
        onManageConnectors()
      } : undefined}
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

      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          side="bottom"
          avoidCollisions={false}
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

