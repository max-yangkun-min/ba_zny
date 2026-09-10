import { FolderGit2, MessageSquare, Plug } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import { useState } from "react"
import * as sessionsApi from "../../api/sessions"
import {
  ConnectorPanel,
  SessionPluginIcon,
  triggerSummary,
  type PluginConnectorItem,
  type PluginConnectorSelection,
} from "@blade-hq/agent-react"
import type { ConnectionProvider } from "../../lib/connection-prompts"
import { getClient } from "../../api/client"
import { ComputerPickerPanel } from "./ComputerPickerPanel"
import { useConnectorActions } from "./connector-actions"

type Connector = {
  id: string
  label: string
  shortLabel: string
  color: string
  path?: string
  iconUrl?: string
  provider?: ConnectionProvider
}

export const REPOSITORY_CONNECTORS: Connector[] = [
  {
    id: "github",
    label: "GitHub",
    shortLabel: "GH",
    color: "#24292f",
    provider: "github",
    path: "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
  },
  {
    id: "gitlab",
    label: "GitLab",
    shortLabel: "GL",
    color: "#fc6d26",
    path: "m23.6 9.593-.034-.087L20.3.981a.85.85 0 0 0-.336-.405.875.875 0 0 0-1.29.494l-2.205 6.748H7.538L5.332 1.07a.86.86 0 0 0-.29-.441.875.875 0 0 0-1.336.351L.433 9.502l-.032.086a6.066 6.066 0 0 0 2.012 7.01l.011.009 8.967 6.743a1.009 1.009 0 0 0 1.22 0l8.967-6.744.013-.01A6.068 6.068 0 0 0 23.6 9.593",
  },
  { id: "gitea", label: "Gitea", shortLabel: "G", color: "#609926", path: "M4.209 4.603c-.247 0-.525.02-.84.088-.333.07-1.28.283-2.054 1.027C-.403 7.25.035 9.685.089 10.052c.065.446.263 1.687 1.21 2.768 1.749 2.141 5.513 2.092 5.513 2.092s.462 1.103 1.168 2.119c.955 1.263 1.936 2.248 2.89 2.367 2.406 0 7.212-.004 7.212-.004s.458.004 1.08-.394c.535-.324 1.013-.893 1.013-.893s.492-.527 1.18-1.73c.21-.37.385-.729.538-1.068 0 0 2.107-4.471 2.107-8.823-.042-1.318-.367-1.55-.443-1.627-.156-.156-.366-.153-.366-.153s-4.475.252-6.792.306c-.508.011-1.012.023-1.512.027v4.474l-.634-.301c0-1.39-.004-4.17-.004-4.17-1.107.016-3.405-.084-3.405-.084s-5.399-.27-5.987-.324c-.187-.011-.401-.032-.648-.032z" },
]

export const OFFICE_CONNECTORS: Connector[] = [
  { id: "feishu", label: "飞书", shortLabel: "飞", color: "#3370ff", provider: "feishu", iconUrl: "/images/connectors/feishu-official.png" },
  {
    id: "wecom",
    label: "企业微信",
    shortLabel: "企",
    color: "#07c160",
    // 企业微信（WeCom）官方品牌图标，不使用普通微信图标
    iconUrl: "/images/connectors/wecom-official.png",
    provider: "wecom",
  },
  { id: "dingtalk", label: "钉钉", shortLabel: "钉", color: "#1677ff", iconUrl: "/images/connectors/dingtalk-official.svg" },
]

function connectionSessionUrl(sessionId: string, provider: ConnectionProvider): string {
  const url = new URL(`/chat/${encodeURIComponent(sessionId)}`, window.location.origin)
  url.searchParams.set("connect", provider)
  return url.toString()
}

/**
 * 输入框工具条的「连接器」入口。
 *
 * 一处入口、一个面板：电脑 / 插件 / 外部账号分区，底部是添加与管理。插件列表与
 * 启用判定来自 `@blade-hq/agent-react` 的共享组件，内置 Web 不各写一份。
 *
 * 实现上刻意只用 `agent/` 内部依赖（Radix 原语 + 相对路径 import）：这一层同时被
 * `apps/web` 和 `browser-extension` 消费，后者的 `#blade-agent-ui` 别名只映射到
 * `src/agent/`，反向依赖 `@/components/` 会让扩展编译不过。需要宿主能力的动作
 * （打开设置、跳市场与技能页）一律走回调。
 *
 * 手机端不再隐藏：窄屏下面板宽度受视口约束，入口本身照常可用。
 */
export function ConnectButton({
  sessionId,
  open,
  onOpenChange,
  onConnectComputer: onConnectComputerProp,
  onOpenAppMarket: onOpenAppMarketProp,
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
  /** 打开设置里的「设备与连接」；不传时从宿主上下文读，仍没有就不渲染该入口。 */
  onConnectComputer?: () => void
  /** 宿主导航：添加/管理连接器都去应用市场。SDK 不硬编码这条路径。 */
  onOpenAppMarket?: () => void
  /** 首页待选插件：只记下本次输入的待选，不激活任何东西。 */
  pendingPlugins?: PluginConnectorSelection[]
  onPendingPluginsChange?: (next: PluginConnectorSelection[]) => void
  pendingPluginsDisabledReason?: string | null
  /** 首页待选电脑：待会话创建后再通过会话接口提交。 */
  pendingComputers?: string[]
  onPendingComputersChange?: (ids: string[]) => void
  onPluginsChanged?: () => void
}) {
  const isBrowserExtension = window.location.protocol.endsWith("-extension:")
  const hostActions = useConnectorActions()
  // 宿主不传 open/onOpenChange 时也要能自己开合：面板里的「连接电脑」「添加连接器」
  // 都要求先收起弹层，只转发给宿主的话，未受控的接入方点完会留下一个悬在设置弹窗
  // 上面的面板。
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const onConnectComputer = onConnectComputerProp ?? hostActions.onConnectComputer
  const onOpenAppMarket = onOpenAppMarketProp ?? hostActions.onOpenAppMarket
  // 触发器要显示「选了哪几个、几个」。会话内的启用状态只有面板知道，所以这里收下
  // 面板的汇报；面板收起后（它在关闭动画结束时卸载）这份结果继续留着。
  const [selectedItems, setSelectedItems] = useState<PluginConnectorItem[]>([])
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [openingProvider, setOpeningProvider] = useState<ConnectionProvider | null>(null)

  const openConnectionSession = async (provider: ConnectionProvider) => {
    if (openingProvider) return
    const nextTab = window.open("about:blank", "_blank")
    if (!nextTab) {
      setConnectionError("浏览器阻止了新页面，请允许弹出窗口后重试")
      return
    }

    setOpeningProvider(provider)
    setConnectionError(null)
    try {
      const { session_id: newSessionId } = await sessionsApi.createSessionWithRequest({
        intent: "",
        solution_id: "general_chat",
        // Connector CLIs are provisioned in the sandbox image. Keep these
        // short-lived connection sessions there even when the user default
        // runtime points at a daemon/native environment.
        runtime_type: "sandbox",
      })
      nextTab.location.replace(connectionSessionUrl(newSessionId, provider))
      setOpen(false)
    } catch {
      nextTab.close()
      setConnectionError("连接会话创建失败，请稍后重试")
    } finally {
      setOpeningProvider(null)
    }
  }

  const renderConnectorGroup = (
    title: string,
    connectors: Connector[],
    Icon: typeof FolderGit2,
    query: string,
  ) => {
    const needle = query.trim().toLowerCase()
    const visible = needle
      ? connectors.filter((connector) => connector.label.toLowerCase().includes(needle))
      : connectors
    if (visible.length === 0) return null
    return (
      <div className="flex items-center gap-1 px-3 py-1">
        <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          <Icon size={14} aria-hidden="true" />
          <span>{title}</span>
        </div>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
          {visible.map((connector) => {
            const available = Boolean(connector.provider)
            const busy = connector.provider === openingProvider
            // 这三个固定显示「连接 / 管理」：不显示登录状态，也不假装有开关。
            // 账号是否已在第三方生效，平台不探测、不缓存、不承诺。
            const label = available ? "连接 / 管理" : "敬请期待"
            return (
              <button
                key={connector.id}
                type="button"
                title={`${connector.label}：${label}`}
                aria-label={`${connector.label}：${label}`}
                aria-disabled={!available}
                disabled={available && Boolean(openingProvider)}
                onClick={() => connector.provider && void openConnectionSession(connector.provider)}
                className={`flex h-6 shrink-0 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-1.5 transition-colors ${
                  available
                    ? "cursor-pointer hover:bg-[hsl(var(--accent))] disabled:cursor-wait"
                    : "cursor-default opacity-55 grayscale"
                }`}
              >
                <span
                  aria-hidden="true"
                  className="flex size-3.5 items-center justify-center text-[9px] font-bold"
                  style={{ color: connector.color }}
                >
                  {busy ? (
                    "…"
                  ) : connector.path ? (
                    <svg viewBox="0 0 24 24" className="size-3 fill-current" role="img" aria-label={connector.label}>
                      <path d={connector.path} />
                    </svg>
                  ) : connector.iconUrl ? (
                    <img src={connector.iconUrl} alt="" className="size-3" />
                  ) : (
                    connector.shortLabel
                  )}
                </span>
                <span className="text-[10px] text-[hsl(var(--muted-foreground))]">{label}</span>
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  // 首页的待选是宿主持有的草稿，不必等面板汇报：第一眼（还没打开过面板）就要能看到
  // 自己选了什么。会话内的启用状态只有面板知道，用它的汇报。
  const triggerItems: Array<Pick<PluginConnectorSelection, "name" | "icon" | "iconSource">> =
    sessionId === null
      ? pendingPlugins ?? []
      : selectedItems.map((item) => ({
          name: item.name,
          icon: item.icon,
          iconSource: item.iconSource,
        }))
  const summary = triggerSummary(triggerItems)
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
          className={`flex h-9 shrink-0 cursor-pointer items-center justify-center gap-0.5 rounded-full border px-2 text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] ${
            summary.total > 0
              ? "border-[hsl(var(--ring))] text-[hsl(var(--foreground))]"
              : "border-[hsl(var(--border))]"
          }`}
        >
          {/* 没有选择时就是一个通用连接器图标；有选择时最多摆 3 个，其余折成数量，
              这样用户在输入框上就能看出自己选过东西，不用每次开面板确认。 */}
          {summary.icons.length === 0 ? (
            <Plug size={14} aria-hidden="true" />
          ) : (
            <>
              {summary.icons.map((item) => (
                <SessionPluginIcon
                  key={item.name}
                  client={getClient()}
                  sessionId={item.iconSource === "account" ? null : sessionId}
                  plugin={item}
                />
              ))}
              {summary.overflow > 0 ? (
                <span className="text-[10px] font-medium">+{summary.overflow}</span>
              ) : null}
            </>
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
              client={getClient()}
              sessionId={sessionId}
              pendingPlugins={pendingPlugins}
              onPendingPluginsChange={onPendingPluginsChange}
              pendingDisabledReason={pendingPluginsDisabledReason}
              onPluginsChanged={onPluginsChanged}
              onSelectedChange={setSelectedItems}
              // 宿主没有「打开设置」的能力时（浏览器扩展、第三方接入方）整个电脑分区
              // 都不渲染：电脑清单只有配上「怎么连接一台新电脑」才构成完整动作。
              renderComputerSection={onConnectComputer ? (query) => (
                <ComputerPickerPanel
                  sessionId={sessionId}
                  query={query}
                  pendingSelection={pendingComputers}
                  onPendingSelectionChange={onPendingComputersChange}
                  onConnectComputer={() => {
                    // 关掉弹层再打开设置：否则旧 Popover 的自动焦点恢复会把焦点抢回去。
                    setOpen(false)
                    onConnectComputer()
                  }}
                />
              ) : undefined}
              // 扩展里没有内置相对路由，也就不生成指向扩展内假路径的入口。
              renderExternalAccounts={isBrowserExtension ? undefined : (query) => (
                <div className="pb-0.5">
                  {renderConnectorGroup("代码仓库", REPOSITORY_CONNECTORS, FolderGit2, query)}
                  {renderConnectorGroup("办公应用", OFFICE_CONNECTORS, MessageSquare, query)}
                  {connectionError ? (
                    <div className="px-3 pb-1 text-[10px] text-[hsl(var(--destructive))]">{connectionError}</div>
                  ) : null}
                </div>
              )}
              renderFooterActions={isBrowserExtension || !onOpenAppMarket ? undefined : () => (
                <div className="py-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      onOpenAppMarket()
                    }}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-[hsl(var(--accent))]"
                  >
                    添加连接器
                    <span aria-hidden="true">→</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      onOpenAppMarket()
                    }}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-[hsl(var(--accent))]"
                  >
                    管理连接器
                    <span aria-hidden="true">→</span>
                  </button>
                </div>
              )}
            />
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
