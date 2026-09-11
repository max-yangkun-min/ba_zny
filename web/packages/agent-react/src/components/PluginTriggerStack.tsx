import type { BladeClient } from "@blade-hq/agent-client"
import { SessionPluginIcon } from "./SessionPluginIcon"
import type { TriggerSummary } from "./connector-panel-types"

export interface PluginTriggerStackProps {
  client: BladeClient
  /** 会话内图标走会话接口；首页待选传 `null`（走账号级目录图标）。 */
  sessionId: string | null
  /** 折叠结果，来自 `triggerSummary`——折叠规则只有那一处。 */
  summary: TriggerSummary
  className?: string
}

/** 头像堆叠里单枚的边长：与面板列表同一档（20），不喧宾夺主。 */
const AVATAR_SIZE = 20

/**
 * 插件名 → 稳定色相（0–359）。
 *
 * 没有图标 token 的插件用显示名首字占位，那个字得能区分「这是不同的插件」——所以
 * 按名字散列取色：同一个插件在任何位置、任何会话都是同一个颜色。按下标取调色板
 * 会随选中顺序变色，看着像换了个人。
 */
function hueOf(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) % 1000003
  return hash % 360
}

/**
 * 首字占位的身份色板。
 *
 * 不是自己调的色：直接取 Tailwind 默认调色板里相隔开的 8 个色相（Slack 那类头像
 * 色板也是这个量级、这个思路），深浅主题各一套。用 Tailwind 默认色而不是新造
 * token，是因为仓库里本来就在用（status、图表那批 bg-red-500 / text-sky-400）。
 *
 * 字色取 800 档而不是 700：100 底 + 700 字在浅色下只有 4.5–5.2:1，而这个字只有
 * 11px，够不上「小字看不清」这条线；100 + 800 各色相都在 6.4:1 以上。
 */
const AVATAR_PALETTE = [
  "bg-violet-100 text-violet-800 dark:bg-violet-500/25 dark:text-violet-200",
  "bg-sky-100 text-sky-800 dark:bg-sky-500/25 dark:text-sky-200",
  "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/25 dark:text-emerald-200",
  "bg-amber-100 text-amber-800 dark:bg-amber-500/25 dark:text-amber-200",
  "bg-rose-100 text-rose-800 dark:bg-rose-500/25 dark:text-rose-200",
  "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200",
  "bg-teal-100 text-teal-800 dark:bg-teal-500/25 dark:text-teal-200",
  "bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-500/25 dark:text-fuchsia-200",
]

/**
 * 触发器上的插件头像堆叠：前三枚圆形头像 + 其余折成 `+N`。
 *
 * 没有图标 token 的插件也用显示名首字占一枚圆——它和别的插件长得不一样，
 * 「我选过它」就看得见；早先把这类项直接剔掉，选中后入口毫无变化。
 *
 * 圆环色取 `--background`（盖住被压住的那枚），与整站头像堆叠同一约定，见
 * `apps/web/src/components/agent-board/ProjectMembers.tsx`：容器没有自己的底色时，
 * 环就等于容器露出来的那层底。图标裁成圆形：插件 logo 多是方的，套在圆按钮里
 * 「方套圆」才是那个视觉冲突的来源。
 */
export function PluginTriggerStack({ client, sessionId, summary, className }: PluginTriggerStackProps) {
  if (summary.total === 0) return null
  const ring = "ring-2 ring-[hsl(var(--background))]"
  return (
    <span className={`flex items-center -space-x-1 ${className ?? ""}`}>
      {summary.visible.map((item) => {
        const label = item.displayName?.trim() || item.name
        // 身份色按插件名定，不看位置：同一个插件在哪一行、排第几个都是同一个颜色。
        const tone = AVATAR_PALETTE[hueOf(item.name) % AVATAR_PALETTE.length]
        return item.icon ? (
          <SessionPluginIcon
            key={item.name}
            client={client}
            sessionId={item.iconSource === "account" ? null : sessionId}
            plugin={item}
            size={AVATAR_SIZE}
            shape="circle"
            className={ring}
          />
        ) : (
          <span
            key={item.name}
            title={label}
            className={`flex shrink-0 items-center justify-center rounded-full font-semibold text-[11px] ${tone} ${ring}`}
            style={{ width: AVATAR_SIZE, height: AVATAR_SIZE }}
          >
            {Array.from(label.trim())[0]?.toUpperCase() ?? "?"}
          </span>
        )
      })}
      {summary.overflow > 0 ? (
        <span
          className={`flex shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] font-medium text-[hsl(var(--muted-foreground))] text-[10px] ${ring}`}
          style={{ width: AVATAR_SIZE, height: AVATAR_SIZE }}
        >
          +{summary.overflow}
        </span>
      ) : null}
    </span>
  )
}
