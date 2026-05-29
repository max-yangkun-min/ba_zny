import { useAuthStore } from "@blade-hq/agent-kit/react"
import { LogOut } from "lucide-react"

export function SidebarUserFooter() {
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const displayName = user?.display_name?.trim() || user?.username?.trim() || "未登录"
  const userInitial = displayName.charAt(0).toUpperCase() || "?"

  return (
    <div className="rounded-lg bg-sidebar-item-active px-3 py-2">
      <div className="flex items-center gap-2.5">
        {user?.avatar_url ? (
          <img
            src={user.avatar_url}
            alt={displayName}
            className="h-8 w-8 shrink-0 rounded-full object-cover"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
            {userInitial}
          </div>
        )}
        <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-[hsl(var(--foreground))]">
          {displayName}
        </div>
        <button
          type="button"
          onClick={logout}
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
          title="退出登录"
        >
          <LogOut size={14} />
        </button>
      </div>
    </div>
  )
}
