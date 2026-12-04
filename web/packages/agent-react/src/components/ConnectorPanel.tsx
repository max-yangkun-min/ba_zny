import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import type { AccountConnector, BladeClient, SessionPluginActivation } from "@blade-hq/agent-client/internal"
import { Loader2, Search } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { PluginConnectorList } from "./PluginConnectorList"
import { useSessionPluginActivation } from "./use-session-plugin-activation"
import { catalogToConnectorItems, filterConnectorItems, type PluginConnectorItem } from "./plugin-connector"
import { selectionFromItem, type PluginConnectorSelection } from "./connector-panel-types"
import { AccountConnectors } from "./AccountConnectors"

export interface ConnectorPanelProps {
  client: BladeClient
  /**
   * `null` 表示首页：插件开关只记下本次输入的待选，不激活任何东西、不建会话、
   * 不启动沙盒或 MCP。待选项随首条消息一起交给宿主处理。
   */
  sessionId: string | null
  /** 首页待选插件；`sessionId` 为 null 时使用。 */
  pendingPlugins?: PluginConnectorSelection[]
  onPendingPluginsChange?: (next: PluginConnectorSelection[]) => void
  /** 首页候选开关不可用时的说明（例如软件工厂模式会先建项目再启动）。 */
  pendingDisabledReason?: string | null
  /** 会话内插件启用/停用结果；宿主据此刷新技能统计。 */
  onPluginsChanged?: (plugin: SessionPluginActivation) => void
  /**
   * 当前已选（首页待选 / 会话内已启用）的插件，按行原样报给宿主。
   *
   * 触发器要在不打开面板时就能显示「选了哪几个、几个」，它自己拿不到这份状态，
   * 所以由面板单向汇报；面板未挂载时宿主保留上一次的结果。
   */
  onSelectedChange?: (items: PluginConnectorItem[]) => void
  onManageConnectors?: () => void
  className?: string
}

function PanelDivider() {
  return <div className="my-1 border-[hsl(var(--border))] border-t" />
}

function PanelTitle({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pt-1 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
      {children}
    </div>
  )
}

export function ConnectorPanel({
  client,
  sessionId,
  pendingPlugins,
  onPendingPluginsChange,
  pendingDisabledReason,
  onPluginsChanged,
  onSelectedChange,
  onManageConnectors,
  className,
}: ConnectorPanelProps) {
  const [query, setQuery] = useState("")
  const [selectedConnectors, setSelectedConnectors] = useState<AccountConnector[]>([])
  const [servicesEmpty, setServicesEmpty] = useState(false)
  const [pendingLoading, setPendingLoading] = useState(true)
  const [pendingError, setPendingError] = useState(false)

  const activation = useSessionPluginActivation({
    client,
    sessionId: sessionId ?? "",
    onChange: onPluginsChanged,
  })
  const { reload, items: sessionItems, catalog: pendingCatalog, catalogScope } = activation

  useEffect(() => {
    if (sessionId) reload()
  }, [reload, sessionId])

  const loadPendingCatalog = useCallback(async () => {
    const scope = catalogScope
    setPendingLoading(true)
    setPendingError(false)
    try {
      await client.plugins.catalog()
    } catch {
      if (client.plugins.getCatalogScope() === scope) setPendingError(true)
    } finally {
      if (client.plugins.getCatalogScope() === scope) setPendingLoading(false)
    }
  }, [client, catalogScope])

  useEffect(() => {
    if (sessionId) return
    void loadPendingCatalog()
  }, [loadPendingCatalog, sessionId])

  const selected = useMemo(
    () => new Set((pendingPlugins ?? []).map((item) => item.name)),
    [pendingPlugins],
  )
  const items = useMemo(() => {
    if (sessionId) return sessionItems
    return catalogToConnectorItems(pendingCatalog ?? []).map((item) => ({
      ...item,
      active: selected.has(item.name),
    }))
  }, [pendingCatalog, selected, sessionId, sessionItems])
  const visibleItems = useMemo(() => {
    const matching = filterConnectorItems(items, query).filter((item) => !isLocalConnectorName(item.name))
    return sessionId ? matching : matching.map((item) => ({ ...item, config: undefined }))
  }, [items, query, sessionId])

  const togglePending = useCallback((item: PluginConnectorItem, next: boolean) => {
    const kept = (pendingPlugins ?? []).filter((entry) => entry.name !== item.name)
    onPendingPluginsChange?.(next ? [...kept, selectionFromItem(item)] : kept)
  }, [onPendingPluginsChange, pendingPlugins])

  const toggle = useCallback((item: PluginConnectorItem, next: boolean) => {
    if (sessionId) activation.toggle(item, next)
    else togglePending(item, next)
  }, [activation, sessionId, togglePending])

  const selectedItems = useMemo(
    () => [
      ...items.filter((item) => item.active && !isLocalConnectorName(item.name)),
      ...selectedConnectors.map((item) => ({
        name: item.name, display_name: item.display_name, icon: item.icon ?? null,
        iconSource: "account" as const, installed: true, active: true,
        status: "valid", projected: false, connector: true,
      })),
    ],
    [items, selectedConnectors],
  )
  const onSelectedChangeRef = useRef(onSelectedChange)
  onSelectedChangeRef.current = onSelectedChange
  const latestSelected = useRef(selectedItems)
  latestSelected.current = selectedItems
  const reportSelected = useCallback(() => {
    onSelectedChangeRef.current?.(latestSelected.current)
  }, [])
  const selectedNames = selectedItems.map((item) => item.name).join("\u0000")

  // biome-ignore lint/correctness/useExhaustiveDependencies: selectedNames 是选中集合的稳定指纹
  useEffect(reportSelected, [reportSelected, selectedNames])

  const failed = sessionId ? activation.listError : pendingError
  const loading = sessionId ? activation.loading : pendingLoading
  const searching = Boolean(query.trim())
  const showPlugins = !searching || loading || failed || visibleItems.length > 0

  return (
    <div className={className}>
      <div className="flex items-center gap-2 border-[hsl(var(--border))] border-b px-3 py-2">
        <Search size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索连接器和插件"
          aria-label="搜索连接器和插件"
          className="min-w-0 flex-1 bg-transparent text-[11px] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
        />
      </div>

      <AccountConnectors client={client} query={query} sessionId={sessionId} pending={selected}
        sectionLabel="服务" onSearchEmptyChange={setServicesEmpty}
        onSelectedChange={setSelectedConnectors} disabledReason={pendingDisabledReason}
        onUse={async (name, label, enabled, icon) => {
          if (sessionId) {
            const result = await client.sessions.setSessionPluginActivation(sessionId, name, enabled)
            onPluginsChanged?.(result.plugin)
          } else {
            const kept = (pendingPlugins ?? []).filter((item) => item.name !== name)
            onPendingPluginsChange?.(enabled ? [...kept, { name, displayName: label, icon: icon ?? null, iconSource: "account" }] : kept)
          }
        }}
      />
      {showPlugins && <>
        {!searching || !servicesEmpty ? <PanelDivider /> : null}
        <PanelTitle>插件</PanelTitle>
        {!sessionId ? (
          <div className="px-3 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            先选中，发送这条消息时会一并启用
          </div>
        ) : null}
        {loading && visibleItems.length === 0 ? (
          <div className="px-3 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <Loader2 size={12} className="mr-1 inline animate-spin" />
            正在获取插件…
          </div>
        ) : null}
        {failed ? (
          <button
            type="button"
            onClick={() => (sessionId ? reload() : void loadPendingCatalog())}
            className="px-3 py-1.5 text-left text-[11px] text-[hsl(var(--muted-foreground))] underline"
          >
            插件列表暂不可用，点击重试
          </button>
        ) : null}
        <PluginConnectorList
          client={client}
          sessionId={sessionId}
          items={visibleItems}
          inFlight={activation.inFlight}
          busy={sessionId ? activation.busy : pendingLoading}
          mutationError={sessionId ? activation.mutationError : false}
          onToggle={toggle}
          onRetry={activation.retry}
          onEditConfig={activation.editConfig}
          configuring={sessionId ? activation.configuring : null}
          onConfigSaved={activation.onConfigSaved}
          onConfigClose={activation.onConfigClose}
          disabledReason={sessionId ? null : pendingDisabledReason}
          emptyText={searching ? null : sessionId ? "尚未安装插件" : "尚未安装插件，去应用市场添加一个"}
          draft={!sessionId}
        />
      </>}

      {searching && servicesEmpty && !showPlugins ? (
        <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">没有匹配的连接器或插件</p>
      ) : null}
      {onManageConnectors ? (
        <>
          <PanelDivider />
          <button type="button" className="w-full rounded-lg px-3 py-2 text-left text-xs hover:bg-[hsl(var(--accent))]"
            onClick={onManageConnectors}>管理连接器</button>
        </>
      ) : null}
    </div>
  )
}
