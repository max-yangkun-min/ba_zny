import type { BladeClient, SessionPluginConfigState } from "@blade-hq/agent-client/internal"
import { Loader2 } from "lucide-react"
import { SessionPluginConfigDialog } from "./SessionPluginConfigDialog"
import { SessionPluginIcon, sessionPluginLabel } from "./SessionPluginIcon"
import type { PluginConnectorItem } from "./plugin-connector"

export interface ConfiguringPlugin {
  name: string
  /**
   * 这次打开表单是不是「为了启用它」。
   *
   * 只有用户在开关上表达了启用意图时才为 true：已经跑起来的插件再保存配置
   * 不应该顺手重启 / 重新激活（见 SessionPluginSelector 的历史约定）。
   */
  pendingActivation: boolean
}

export interface PluginConnectorListProps {
  client: BladeClient
  /** 会话内插件用会话接口取图标；首页候选（null）用账号级目录。 */
  sessionId: string | null
  items: PluginConnectorItem[]
  /** 正在提交意图的行；开关转圈，但仍然可点（点是取消）。 */
  inFlight: Record<string, true>
  /** 有启用/停用请求在飞，会写服务端的行先锁住次要操作。 */
  busy: boolean
  /** 上一次操作失败，给出重试入口。 */
  mutationError: boolean
  onToggle: (item: PluginConnectorItem, next: boolean) => void
  onRetry: (item: PluginConnectorItem) => void
  onEditConfig: (item: PluginConnectorItem) => void
  configuring: ConfiguringPlugin | null
  onConfigSaved: (state: SessionPluginConfigState) => void
  onConfigClose: () => void
  /** 开关不可用时说明原因，而不是静默禁用。 */
  disabledReason?: string | null
  /**
   * 列表本身不可用（读取失败 / 搜索无结果）时的说明；有值时不再叠加「还没装插件」，
   * 否则会把一次故障或一次没搜到说成「你这个账号没装东西」。
   */
  unavailableText?: string | null
  emptyText: string
  /** 首页待选模式：开关的语义是"待选"，不是"已经启用"。 */
  draft?: boolean
}

function PluginSwitch({
  label,
  checked,
  pending,
  disabled,
  /** 首页的开关只是"这次输入的待选"，不是"已经启用"，措辞必须跟着分。 */
  draft = false,
  onToggle,
}: {
  label: string
  checked: boolean
  pending: boolean
  disabled: boolean
  draft?: boolean
  onToggle: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={draft ? `${label} 待选` : `${label} 启用`}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
      className={`relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? "border-transparent bg-[hsl(213_94%_55%)]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--muted))]"
      }`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-[16px]" : "translate-x-[2px]"
        }`}
      >
        {pending ? <Loader2 size={9} className="animate-spin text-[hsl(var(--muted-foreground))]" /> : null}
      </span>
    </button>
  )
}

/**
 * 连接器面板里的插件列表。
 *
 * 首页与会话共用同一份渲染：开关是开关，候选是候选，行的存在与状态无关——
 * 没启用、没图标也要显示名称和占位，不隐藏整行。
 */
export function PluginConnectorList({
  client,
  sessionId,
  items,
  inFlight,
  busy,
  mutationError,
  onToggle,
  onRetry,
  onEditConfig,
  configuring,
  onConfigSaved,
  onConfigClose,
  disabledReason,
  unavailableText,
  emptyText,
  draft = false,
}: PluginConnectorListProps) {
  const configuringItem = configuring
    ? items.find((item) => item.name === configuring.name) ?? null
    : null

  return (
    <div className="py-0.5">
      {disabledReason ? (
        <div className="px-3 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
          {disabledReason}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="px-3 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
          {unavailableText ?? emptyText}
        </div>
      ) : null}
      {items.map((item) => {
        const label = sessionPluginLabel(item)
        // 已经启用的行永远可以关掉：包被卸载/不在安装列表里时也得让用户收回授权，
        // 否则他只能带着一个已经不可用的启用态，还看不到任何解释。
        const actionable = (!disabledReason && item.installed !== false) || item.active
        const pending = Boolean(inFlight[item.name])
        const checked = item.active
        return (
          <div key={item.name} className="group px-3 py-1">
            <div className="flex items-center gap-2">
              <SessionPluginIcon
                client={client}
                sessionId={item.iconSource === "account" ? null : sessionId}
                plugin={item}
              />
              {/* 长名称截断但仍能查到全名；开关固定宽度，不挤占文字。 */}
              <span className="min-w-0 flex-1 truncate text-[11px]" title={label}>
                {label}
              </span>
              {/* 配置入口就在这一行里，不另起一行写状态：
                  已配置的用 hover 才出现的「更新配置」（静态态不摆一个天天点不动的
                  链接，占位常隐所以行内不跳）；没填完/声明有问题的用常显的
                  「填写配置」——那是用户此刻必须做的事，不能藏在 hover 里。
                  配置加密存在服务端、按 user_id + 插件寻址（不按会话复制），填过一次
                  每个会话都带着它，所以入口要一直找得到。 */}
              {item.auth_status === "expired" || item.auth_status === "login_required" || item.auth_status === "unavailable" ? (
                <button type="button" disabled={!sessionId || busy} onClick={() => onEditConfig(item)} className="shrink-0 text-[10px] underline">
                  {item.auth_status === "expired" ? "登录已过期" : item.auth_status === "unavailable" ? "暂时不可用" : "未登录"}
                </button>
              ) : null}
              {!draft && item.config === "configured" ? (
                <button
                  type="button"
                  title="更新该插件的配置"
                  disabled={busy || !sessionId}
                  onClick={() => onEditConfig(item)}
                  className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))] underline opacity-0 [@media(hover:none)]:opacity-100 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  更新配置
                </button>
              ) : null}
              {!draft && (item.config === "required" || item.config === "error") ? (
                <button
                  type="button"
                  title="该插件需要填写配置"
                  disabled={busy || !sessionId}
                  onClick={() => onEditConfig(item)}
                  className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))] underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  填写配置
                </button>
              ) : null}
              <PluginSwitch
                label={label}
                checked={checked}
                pending={pending}
                draft={draft}
                // 慢准备/慢激活期间开关必须仍然可点：用户是在取消它，不是在排队。
                disabled={!actionable}
                onToggle={(next) => onToggle(item, next)}
              />
            </div>
            {/* 待选行没有服务端状态可言：说它「暂不可用」是凭空吓人。这一行只在
                会话内、且真的有一个已提交但没跑起来的插件时才出现。 */}
            {!draft && item.active && item.status !== "valid" && item.status !== "required" ? (
              <div className="mt-0.5 flex items-center gap-2 pl-7 text-[10px] text-[hsl(var(--muted-foreground))]">
                <span>{item.reason || "插件暂不可用"}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRetry(item)}
                  className="underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  重试
                </button>
              </div>
            ) : null}
          </div>
        )
      })}
      {mutationError ? (
        <div className="px-3 pt-1 text-[10px] text-[hsl(var(--destructive))]">
          操作未完成，请重试
        </div>
      ) : null}
      {configuring && configuringItem && sessionId ? (
        <SessionPluginConfigDialog
          client={client}
          sessionId={sessionId}
          plugin={configuringItem}
          onSaved={onConfigSaved}
          onClose={onConfigClose}
        />
      ) : null}
    </div>
  )
}
