import { useSettingsDialog } from "@/components/settings/settings-dialog-store"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  resolveEffectiveTheme,
  useAuthStore,
  useRuntimeFeaturesStore,
  useUiStore,
} from "@/agent"
import { MEMORIES_ROUTE } from "@/agent/routes"
import { BookMarked, LogOut, MoreHorizontal, Moon, Settings, Sun } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"

interface SidebarUserFooterProps {
  variant?: "expanded" | "rail"
}

export function SidebarUserFooter({ variant = "expanded" }: SidebarUserFooterProps) {
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [, navigate] = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const { openSettings } = useSettingsDialog()

  const displayName = user?.display_name?.trim() || user?.username?.trim() || "未登录"
  const userInitial = displayName.charAt(0).toUpperCase() || "?"
  const isAdmin = Boolean(user?.is_admin)
  // aria-label 会盖住行内文字，可见的「管理员」徽标自己要进无障碍名称，否则
  // 屏幕阅读器用户听不出这个账号是管理员。
  const adminSuffix = isAdmin ? "（管理员）" : ""

  const avatar = user?.avatar_url ? (
    <img
      src={user.avatar_url}
      alt={displayName}
      className="h-7 w-7 shrink-0 rounded-full object-cover"
      referrerPolicy="no-referrer"
    />
  ) : (
    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--brand))] text-[13px] font-semibold text-[hsl(var(--brand-foreground))]">
      {userInitial}
    </span>
  )

  const menu = (
    <PopoverContent
      side={variant === "rail" ? "right" : "top"}
      align={variant === "rail" ? "end" : "start"}
      sideOffset={8}
      className="w-56 gap-0 p-1 text-[13px]"
    >
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false)
          openSettings()
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <Settings size={16} aria-hidden="true" />
        设置
      </button>
      {memoryEnabled ? (
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false)
            navigate(MEMORIES_ROUTE)
          }}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <BookMarked size={16} aria-hidden="true" />
          我的记忆
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => {
          setTheme(effectiveTheme === "dark" ? "light" : "dark")
          setMenuOpen(false)
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
      >
        {effectiveTheme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
        {effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
      </button>
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false)
          logout()
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive))/0.1]"
      >
        <LogOut size={16} aria-hidden="true" />
        退出登录
      </button>
    </PopoverContent>
  )

  return (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      {variant === "rail" ? (
        <PopoverTrigger asChild>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center overflow-hidden rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
            title={displayName}
            aria-label={`用户菜单：${displayName}`}
          >
            {avatar}
          </button>
        </PopoverTrigger>
      ) : (
        // 原型形态：头像 + 名字 + 「⋯」，整行都可点击打开账号菜单。
        <PopoverTrigger asChild>
          <button
            type="button"
            className="group/account flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
            title={`账号详情${adminSuffix}`}
            aria-label={`账号详情：${displayName}${adminSuffix}`}
          >
            {avatar}
            {/* 名字和徽标同一个 flex 项：名字是 flex-1 的话徽标会被推到行尾贴着
                「⋯」，读起来就不像在名字旁边了。名字仍 truncate，徽标不参与压缩。 */}
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="min-w-0 truncate text-[14px] font-medium text-[hsl(var(--foreground))]">
                {displayName}
              </span>
              {isAdmin ? (
                // 底色用半透明填充令牌：侧栏底在浅色下跟 --muted/--accent 几乎同值，
                // 用实色令牌徽标会看不出来。描边不加：`* { border-color: var(--border) }`
                // 是无层级规则，会盖掉所有 Tailwind 的 border-[color]，写了也不生效。
                // 文字色比 muted-foreground 深一档：10px 小字在填充底上要过 AA，
                // muted-foreground 实测只有 4.0:1。
                <span className="shrink-0 rounded-full bg-[hsl(var(--swf-fill-dark))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[hsl(var(--secondary-foreground))]">
                  管理员
                </span>
              ) : null}
            </span>
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors group-hover/account:text-[hsl(var(--foreground))]">
              <MoreHorizontal size={18} aria-hidden="true" />
            </span>
          </button>
        </PopoverTrigger>
      )}
      {menu}
    </Popover>
  )
}
