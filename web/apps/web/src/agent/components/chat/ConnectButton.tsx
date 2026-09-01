import { FolderGit2, MessageSquare, Plug } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import { useState } from "react"
import * as sessionsApi from "../../api/sessions"
import type { ConnectionProvider } from "../../lib/connection-prompts"
import { ComputerPickerPanel } from "./ComputerPickerPanel"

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
  const isBrowserExtension = window.location.protocol.endsWith("-extension:")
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
      onOpenChange?.(false)
    } catch {
      nextTab.close()
      setConnectionError("连接会话创建失败，请稍后重试")
    } finally {
      setOpeningProvider(null)
    }
  }

  const renderConnectorGroup = (title: string, connectors: Connector[], Icon: typeof FolderGit2) => (
    <div className="flex items-center gap-1 px-3 py-1">
      <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <Icon size={14} aria-hidden="true" />
        <span>{title}</span>
      </div>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
        {connectors.map((connector) => {
          const available = Boolean(connector.provider)
          const busy = connector.provider === openingProvider
          const tooltip = available ? "打开新页面连接" : "敬请期待"
          return (
            <button
              key={connector.id}
              type="button"
              title={tooltip}
              aria-label={`${connector.label}：${tooltip}`}
              aria-disabled={!available}
              disabled={available && Boolean(openingProvider)}
              onClick={() => connector.provider && void openConnectionSession(connector.provider)}
              className={`flex size-8 shrink-0 items-center justify-center rounded-md p-1 transition-colors ${
                available
                  ? "cursor-pointer hover:bg-[hsl(var(--accent))] disabled:cursor-wait"
                  : "cursor-default opacity-55 grayscale"
              }`}
            >
              <span
                aria-hidden="true"
                className="flex size-5 items-center justify-center text-[9px] font-bold"
                style={{ color: connector.color }}
              >
                {busy ? (
                  "…"
                ) : connector.path ? (
                  <svg viewBox="0 0 24 24" className="size-3.5 fill-current" role="img" aria-label={connector.label}>
                    <path d={connector.path} />
                  </svg>
                ) : connector.iconUrl ? (
                  <img src={connector.iconUrl} alt="" className="size-3.5" />
                ) : (
                  connector.shortLabel
                )}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )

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

            {!isBrowserExtension ? (
              <div className="mt-1 border-[hsl(var(--border))] border-t">
                {renderConnectorGroup("连接外部代码仓库", REPOSITORY_CONNECTORS, FolderGit2)}
                {renderConnectorGroup("连接外部办公应用", OFFICE_CONNECTORS, MessageSquare)}
                {connectionError ? <div className="px-3 pb-2 text-[10px] text-red-500">{connectionError}</div> : null}
              </div>
            ) : null}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </div>
  )
}
