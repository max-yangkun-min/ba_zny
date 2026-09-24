import { resolveAgentIcon } from "@/lib/agent-icons"

export function MemberAvatar({
  name,
  avatarUrl,
  icon,
  isAgent,
  working = false,
  size = 32,
}: {
  name: string
  /** 图片地址。**只接受 URL**——智能体配的图标名走 `icon`。 */
  avatarUrl?: string
  /** 智能体的预设图标名（sparkles / briefcase…）。 */
  icon?: string
  isAgent?: boolean
  /** 干活中：头像右下角一盏呼吸灯。 */
  working?: boolean
  size?: number
}) {
  const badge = working ? (
    <span
      className="absolute -bottom-0.5 -right-0.5 rounded-full bg-background p-[1px]"
      title="正在工作"
    >
      <span className="block h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
    </span>
  ) : null

  if (avatarUrl) {
    return (
      <span className="relative shrink-0" style={{ width: size, height: size }}>
        <img
          src={avatarUrl}
          alt={name}
          className="h-full w-full rounded-full object-cover"
        />
        {badge}
      </span>
    )
  }
  // 智能体按它配置的图标渲染；名字认不出来（老数据、手填的）退回 Bot。
  const Icon = isAgent ? resolveAgentIcon(icon) : null
  return (
    <div
      className={`relative flex shrink-0 items-center justify-center rounded-full text-[11px] font-medium ${
        isAgent
          ? "bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
          : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200"
      }`}
      style={{ width: size, height: size }}
    >
      {Icon ? <Icon size={size * 0.55} /> : name.slice(0, 1) || "?"}
      {badge}
    </div>
  )
}
