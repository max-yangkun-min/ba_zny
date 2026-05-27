import { cn } from "@/lib/utils"
import { SettingsDialog } from "@/components/settings/SettingsDialog"
import {
  resolveEffectiveTheme,
  useRuntimeFeaturesStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import {
  BookMarked,
  CalendarClock,
  ChevronDown,
  LogOut,
  Moon,
  Settings,
  Sun,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"

interface HeaderActionsProps {
  className?: string
  avatarUrl?: string | null
  displayName?: string | null
  bizRoleName?: string | null
  sessionId?: string | null
  sessionMemoryEnabled?: boolean | null
  onLogout: () => void
}

export function HeaderActions({
  className,
  avatarUrl,
  displayName,
  bizRoleName,
  sessionId,
  sessionMemoryEnabled,
  onLogout,
}: HeaderActionsProps) {
  const [, navigate] = useLocation()
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [menuOpen, setMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const userDisplayName = displayName?.trim() || "未登录"
  const rawRoleLabel = bizRoleName?.trim() || null
  const roleLabel = rawRoleLabel === "默认角色" ? null : rawRoleLabel
  const initial = userDisplayName.charAt(0).toUpperCase() || "U"

  useEffect(() => {
    if (!menuOpen) return
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false)
      }
    }
    window.addEventListener("pointerdown", closeOnPointerDown)
    window.addEventListener("keydown", closeOnEscape)
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown)
      window.removeEventListener("keydown", closeOnEscape)
    }
  }, [menuOpen])

  return (
    <>
      <div ref={menuRef} className={cn("relative flex items-center gap-2", className)}>
        <button
          type="button"
          onClick={() => setMenuOpen((current) => !current)}
          className="inline-flex h-8 items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] pl-1 pr-2.5 text-[12px] text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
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
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))/0.12] text-[11px] font-medium text-[hsl(var(--primary))]">
              {initial}
            </span>
          )}
          <span className="max-w-24 truncate font-mono">{userDisplayName}</span>
          {roleLabel ? (
            <span className="max-w-20 truncate rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
              {roleLabel}
            </span>
          ) : null}
          <ChevronDown size={13} className="text-[hsl(var(--muted-foreground))]" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 top-[calc(100%+8px)] z-40 min-w-40 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-lg"
          >
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                setSettingsOpen(true)
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              <Settings size={13} />
              设置
            </button>
            {memoryEnabled && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false)
                  setMemoryOpen(true)
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                role="menuitem"
              >
                <BookMarked size={13} />
                我的记忆
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                navigate("/scheduled")
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              <CalendarClock size={13} />
              定时任务
            </button>
            <button
              type="button"
              onClick={() => {
                setTheme(effectiveTheme === "dark" ? "light" : "dark")
                setMenuOpen(false)
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              {effectiveTheme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
              {effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                onLogout()
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              <LogOut size={13} />
              退出登录
            </button>
          </div>
        )}
      </div>

      {memoryOpen && (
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
              <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
                我的记忆
              </div>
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
      )}

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        sessionId={sessionId}
        sessionMemoryEnabled={sessionMemoryEnabled}
      />
    </>
  )
}
