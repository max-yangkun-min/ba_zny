import { SettingsDialog } from "@/components/settings/SettingsDialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSurfaceScope } from "./use-surface-scope"
import {
  resolveEffectiveTheme,
  useAuthStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { BookMarked, LogOut, MoreHorizontal, Moon, Settings, Sun, X } from "lucide-react"
import { useState } from "react"

interface SidebarUserFooterProps {
  variant?: "expanded" | "rail"
}

export function SidebarUserFooter({ variant = "expanded" }: SidebarUserFooterProps) {
  const [surfaceAnchorRef, surfaceScopeClass] = useSurfaceScope()
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )

  const [menuOpen, setMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)

  const displayName = user?.display_name?.trim() || user?.username?.trim() || "未登录"
  const userInitial = displayName.charAt(0).toUpperCase() || "?"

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
      className={`w-56 gap-0 p-1 text-[13px] ${surfaceScopeClass}`}
    >
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false)
          setSettingsOpen(true)
        }}
        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <Settings size={15} aria-hidden="true" />
        设置
      </button>
      {memoryEnabled ? (
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false)
            setMemoryOpen(true)
          }}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <BookMarked size={15} aria-hidden="true" />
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
        {effectiveTheme === "dark" ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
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
        <LogOut size={15} aria-hidden="true" />
        退出登录
      </button>
    </PopoverContent>
  )

  return (
    // display:contents 不产生布局盒，只用来给 useSurfaceScope 提供一个定位锚点。
    <div ref={surfaceAnchorRef} className="contents">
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
              title="账号详情"
              aria-label={`账号详情：${displayName}`}
            >
              {avatar}
              <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-[hsl(var(--foreground))]">
                {displayName}
              </span>
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors group-hover/account:text-[hsl(var(--foreground))]">
                <MoreHorizontal size={18} aria-hidden="true" />
              </span>
            </button>
          </PopoverTrigger>
        )}
        {menu}
      </Popover>

      {memoryOpen ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setMemoryOpen(false)}
        >
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop propagation on modal container */}
          <div
            className="h-[min(760px,calc(100vh-2rem))] w-[min(1040px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex h-11 items-center justify-between border-b border-[hsl(var(--border))] px-4">
              <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">我的记忆</div>
              <button
                type="button"
                onClick={() => setMemoryOpen(false)}
                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                aria-label="关闭记忆弹窗"
              >
                <X size={14} />
              </button>
            </div>
            <iframe
              title="我的记忆"
              src="/memories"
              className="h-[calc(100%-2.75rem)] w-full border-0 bg-[hsl(var(--background))]"
            />
          </div>
        </div>
      ) : null}

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        sessionId={activeSessionId}
        sessionMemoryEnabled={session?.memory_enabled}
      />
    </div>
  )
}
