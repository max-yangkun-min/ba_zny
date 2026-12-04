import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import type { AccountConnector, BladeClient, SessionPluginActivation } from "@blade-hq/agent-client/internal"
import { Loader2, Search } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { PluginConnectorList } from "./PluginConnectorList"
import { useSessionPluginActivation } from "./use-session-plugin-activation"
import { catalogToConnectorItems, filterConnectorItems, type PluginConnectorItem } from "./plugin-connector"
import { selectionFromItem, type PluginConnectorSelection, type ConnectorSections } from "./connector-panel-types"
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
  /** 宿主注入：电脑分区。参数是搜索词，宿主自己决定怎么过滤。 */
  visibleSections?: ConnectorSections
  renderComputerSection?: (query: string) => ReactNode
  /** 宿主注入：手机分区，渲染在电脑下面。参数是搜索词。 */
  renderPhoneSection?: (query: string) => ReactNode
  /** 宿主注入：外部账号分区（飞书 / GitHub 等固定连接入口）。 */
  renderExternalAccounts?: (query: string) => ReactNode
  /** 宿主注入：底部操作区；不注入就不渲染这一块。 */
  renderFooterActions?: () => ReactNode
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

/**
 * 统一连接器面板：顶部搜索、按「电脑 / 插件 / 外部账号」分区、底部添加与管理。
 *
 * 插件分区是这一层唯一的共享实现：首页和会话用同一个列表、同一套启用判定，
 * 判定不各写一份。电脑与外部账号由宿主注入——那些入口需要宿主的路由与 CLI
 * 引导，SDK 不硬编码内部路径，也不替第三方决定跳到哪里。
 */
export function ConnectorPanel({
  client,
  sessionId,
  pendingPlugins,
  onPendingPluginsChange,
  pendingDisabledReason,
  onPluginsChanged,
  onSelectedChange,
  visibleSections,
  renderComputerSection,
  renderPhoneSection,
  renderExternalAccounts,
  renderFooterActions,
  className,
}: ConnectorPanelProps) {
  const showPlugins = visibleSections?.plugins !== false
  const showComputers = visibleSections?.computers !== false
  const showAccounts = visibleSections?.accounts !== false
  const [query, setQuery] = useState("")
  const [selectedConnectors, setSelectedConnectors] = useState<AccountConnector[]>([])
  const [pendingLoading, setPendingLoading] = useState(false)
  const [pendingError, setPendingError] = useState(false)

  const activation = useSessionPluginActivation({
    client,
    sessionId: showPlugins ? (sessionId ?? "") : "",
    onChange: onPluginsChanged,
  })
  const { reload, items: sessionItems, catalog: pendingCatalog, catalogScope } = activation

  useEffect(() => {
    if (showPlugins && sessionId) reload()
  }, [reload, sessionId, showPlugins])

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
    if (!showPlugins || sessionId) return
    void loadPendingCatalog()
  }, [loadPendingCatalog, sessionId, showPlugins])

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
  const visibleItems = useMemo(
    () => (sessionId
      ? filterConnectorItems(items, query)
      : filterConnectorItems(items, query).map((item) => ({ ...item, config: undefined }))),
    [items, query, sessionId],
  )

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
      ...(showPlugins ? items.filter((item) => item.active && !isLocalConnectorName(item.name)) : []),
      ...(showAccounts ? selectedConnectors : []).map((item) => ({
        name: item.name, display_name: item.display_name, icon: item.icon ?? null,
        iconSource: "account" as const, installed: true, active: true,
        status: "valid", projected: false, connector: true,
      })),
    ],
    [items, selectedConnectors, showPlugins, showAccounts],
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

  return (
    <div className={className}>
      <div className="flex items-center gap-2 border-[hsl(var(--border))] border-b px-3 py-2">
        <Search size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索连接器"
          aria-label="搜索连接器"
          className="min-w-0 flex-1 bg-transparent text-[11px] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
        />
      </div>

      {showComputers && renderComputerSection ? (
        <>
          <PanelTitle>电脑</PanelTitle>
          {renderComputerSection(query)}
        </>
      ) : null}

      {showComputers && renderPhoneSection ? renderPhoneSection(query) : null}

      {showAccounts && <>
        <PanelDivider />
        <AccountConnectors
          client={client} query={query} sessionId={sessionId} pending={selected}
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
      </>}
      {showPlugins && <>
        <PanelDivider />
        <PanelTitle>插件</PanelTitle>
        {!sessionId ? (
          <div className="px-3 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            先选中，发送这条消息时会一并启用
          </div>
        ) : null}
        {(sessionId ? activation.loading : pendingLoading) && visibleItems.length === 0 ? (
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
          items={visibleItems.filter((item) => !isLocalConnectorName(item.name))}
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
          unavailableText={
            failed
              ? null
              : query.trim()
                ? "没有匹配的插件"
                : null
          }
          emptyText={sessionId ? "尚未安装插件" : "尚未安装插件，去应用市场添加一个"}
          draft={!sessionId}
        />
      </>}

      {showAccounts && renderExternalAccounts ? (
        <>
          <PanelDivider />
          <PanelTitle>外部账号</PanelTitle>
          {renderExternalAccounts(query)}
        </>
      ) : null}

      {renderFooterActions ? (
        <>
          <PanelDivider />
          {renderFooterActions()}
        </>
      ) : null}
    </div>
  )
}
