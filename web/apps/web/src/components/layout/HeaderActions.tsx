import { openRechargeDialog, useRechargeAvailable } from "@/components/recharge/recharge-dialog-store"
import { useWebAppearance } from "@/agent/theme/use-web-appearance"
import { cn } from "@/lib/utils"
import { useSettingsDialog } from "@/components/settings/settings-dialog-store"
import {
  useRuntimeFeaturesStore,
  useUiStore,
} from "@/agent"
import { MEMORIES_ROUTE } from "@/agent/routes"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import {
  BookMarked,
  ChevronDown,
  LogOut,
  Moon,
  Settings,
  Sun,
  Wallet,
} from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"

const MENU_ITEM_CLASS =
  "gap-2 rounded-none px-3 py-2 text-[11px] focus:bg-accent [&_svg:not([class*='size-'])]:size-3.5"

interface HeaderActionsProps {
  className?: string
  avatarUrl?: string | null
  displayName?: string | null
  bizRoleName?: string | null
  onLogout: () => void
}

export function HeaderActions({
  className,
  avatarUrl,
  displayName,
  bizRoleName,
  onLogout,
}: HeaderActionsProps) {
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const effectiveTheme = useUiStore((state) => state.effectiveTheme)
  const setTheme = useUiStore((state) => state.setTheme)
  const { styleTheme } = useWebAppearance()
  const [, navigate] = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const { openSettings } = useSettingsDialog()
  const rechargeAvailable = useRechargeAvailable()
  const userDisplayName = displayName?.trim() || "未登录"
  const rawRoleLabel = bizRoleName?.trim() || null
  const roleLabel = rawRoleLabel === "默认角色" ? null : rawRoleLabel
  const initial = userDisplayName.charAt(0).toUpperCase() || "U"

  return (
    <>
      <div className={cn("relative flex items-center gap-2", className)}>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-card pl-1 pr-2.5 text-[12px] text-foreground transition-colors hover:border-ring hover:bg-accent"
              title="用户菜单"
            >
              {avatarUrl ? (
                <img
                  src={avatarUrl}
                  alt={userDisplayName}
                  className="h-6 w-6 rounded-full object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))/0.12] text-[11px] font-medium text-primary">
                  {initial}
                </span>
              )}
              <span className="max-w-24 truncate font-mono max-[520px]:hidden">{userDisplayName}</span>
              {roleLabel ? (
                <span className="max-w-20 truncate rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground max-[640px]:hidden">
                  {roleLabel}
                </span>
              ) : null}
              <ChevronDown size={14} className="text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent
            align="end"
            sideOffset={8}
            className="w-auto min-w-40 overflow-hidden rounded-lg border border-border bg-popover p-0 py-1 text-[11px] text-popover-foreground shadow-[var(--swf-shadow-overlay)] ring-0"
          >
            <DropdownMenuItem onSelect={() => openSettings()} className={MENU_ITEM_CLASS}>
              <Settings size={14} />
              设置
            </DropdownMenuItem>
            {rechargeAvailable && (
              <DropdownMenuItem onSelect={openRechargeDialog} className={MENU_ITEM_CLASS}>
                <Wallet size={14} aria-hidden="true" />
                余额充值
              </DropdownMenuItem>
            )}
            {memoryEnabled && (
              <DropdownMenuItem onSelect={() => navigate(MEMORIES_ROUTE)} className={MENU_ITEM_CLASS}>
                <BookMarked size={14} />
                我的记忆
              </DropdownMenuItem>
            )}
            {styleTheme !== "win98" && styleTheme !== "zny" && <DropdownMenuItem
              onSelect={() => setTheme(effectiveTheme === "dark" ? "light" : "dark")}
              className={MENU_ITEM_CLASS}
            >
              {effectiveTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              {effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            </DropdownMenuItem>}
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => onLogout()}
              className={cn(MENU_ITEM_CLASS, "text-destructive data-[variant=destructive]:focus:bg-accent dark:data-[variant=destructive]:focus:bg-accent")}
            >
              <LogOut size={14} />
              退出登录
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  )
}
