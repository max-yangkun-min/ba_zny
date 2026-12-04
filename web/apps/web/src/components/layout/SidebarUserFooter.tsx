import { openRechargeDialog, useRechargeAvailable } from "@/components/recharge/recharge-dialog-store"
import { useWebAppearance } from "@/agent/theme/use-web-appearance"
import { useSettingsDialog } from "@/components/settings/settings-dialog-store"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  useAuthStore,
  useRuntimeFeaturesStore,
  useUiStore,
} from "@/agent"
import { MEMORIES_ROUTE } from "@/agent/routes"
import { BookMarked, LogOut, MessageSquareWarning, MoreHorizontal, Moon, Settings, Sun, UserRound, Wallet } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import { useAccountMenuActions } from "./use-account-menu-actions"
import { useFeedbackUnread } from "./use-feedback-unread"

interface SidebarUserFooterProps {
  variant?: "expanded" | "rail"
  pollFeedback?: boolean
}

export function SidebarUserFooter({ variant = "expanded", pollFeedback = true }: SidebarUserFooterProps) {
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const effectiveTheme = useUiStore((state) => state.effectiveTheme)
  const setTheme = useUiStore((state) => state.setTheme)
  const { styleTheme } = useWebAppearance()
  const [, navigate] = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const { openProfile, openFeedback, profileDialog } = useAccountMenuActions(() => setMenuOpen(false))
  const { openSettings } = useSettingsDialog()
  const rechargeAvailable = useRechargeAvailable()
  // 有未读回复才出现红点；0 条时什么都不渲染，不占宽度。
  const feedbackUnread = useFeedbackUnread(pollFeedback)

  const displayName = user?.display_name?.trim() || user?.username?.trim() || "未登录"
  const userInitial = displayName.charAt(0).toUpperCase() || "?"
  const isAdmin = Boolean(user?.is_admin)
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
      {user && <button
        type="button"
        onClick={openProfile}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
      >
        <UserRound size={16} aria-hidden="true" />
        我的资料
      </button>}
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false)
          openSettings()
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
      >
        <Settings size={16} aria-hidden="true" />
        设置
      </button>
      {rechargeAvailable && (
        <button type="button" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-accent" onClick={() => {
          setMenuOpen(false)
          openRechargeDialog()
        }}>
          <Wallet size={16} aria-hidden="true" />
          余额充值
        </button>
      )}
      {memoryEnabled ? (
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false)
            navigate(MEMORIES_ROUTE)
          }}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
        >
          <BookMarked size={16} aria-hidden="true" />
          我的记忆
        </button>
      ) : null}
      <button
        type="button"
        onClick={openFeedback}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
      >
        <MessageSquareWarning size={16} aria-hidden="true" />
        <span className="flex-1">意见反馈</span>
        {feedbackUnread > 0 ? (
          <span
            className="rounded-full bg-[hsl(var(--destructive))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
            aria-label={`${feedbackUnread} 条新回复`}
          >
            {feedbackUnread}
          </span>
        ) : null}
      </button>
      {styleTheme !== "win98" && <button
        type="button"
        onClick={() => {
          setTheme(effectiveTheme === "dark" ? "light" : "dark")
          setMenuOpen(false)
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-accent"
      >
        {effectiveTheme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
        {effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
      </button>}
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false)
          logout()
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-destructive transition-colors hover:bg-[hsl(var(--destructive))/0.1]"
      >
        <LogOut size={16} aria-hidden="true" />
        退出登录
      </button>
    </PopoverContent>
  )

  return (
    <>
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        {variant === "rail" ? (
          <PopoverTrigger asChild>
            <button
              type="button"
              className="grid h-8 w-8 place-items-center overflow-hidden rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={displayName}
              aria-label={`用户菜单：${displayName}`}
            >
              {avatar}
            </button>
          </PopoverTrigger>
        ) : (
          <PopoverTrigger asChild>
            <button
              type="button"
              className="group/account flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={`账号详情${adminSuffix}`}
              aria-label={`账号详情：${displayName}${adminSuffix}`}
            >
              {avatar}
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="min-w-0 truncate text-[14px] font-medium text-foreground">
                  {displayName}
                </span>
                {isAdmin ? (
                  <span className="shrink-0 rounded-full bg-[hsl(var(--swf-fill-dark))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-secondary-foreground">
                    管理员
                  </span>
                ) : null}
              </span>
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors group-hover/account:text-foreground">
                <MoreHorizontal size={18} aria-hidden="true" />
              </span>
            </button>
          </PopoverTrigger>
        )}
        {menu}
      </Popover>
      {profileDialog}
    </>
  )
}
