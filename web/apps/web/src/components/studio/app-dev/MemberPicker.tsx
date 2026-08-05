import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Check, Search, UserPlus, X } from "lucide-react"
import { useMemo, useState } from "react"

export interface PickableUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
}

function displayName(u: PickableUser): string {
  return u.display_name?.trim() || u.username
}

interface MemberPickerProps {
  users: PickableUser[]
  /** Selected collaborator user ids (excludes the current user / creator). */
  value: string[]
  onChange: (next: string[]) => void
  /** Current user id — shown as a fixed "我" chip and never selectable. */
  currentUserId?: string
  disabled?: boolean
}

function initial(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?"
}

function Avatar({ user, size = 18 }: { user: PickableUser; size?: number }) {
  if (user.avatar_url) {
    return (
      <img
        src={user.avatar_url}
        alt={displayName(user)}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    )
  }
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[9px] font-medium text-[hsl(var(--muted-foreground))]"
      style={{ width: size, height: size }}
    >
      {initial(displayName(user))}
    </span>
  )
}

/**
 * 创建软件工厂项目时选择协作成员。复用可删除 chip + 弹层多选的模式：
 * 已选成员在输入框上方以 chip 展示，可逐个移除；点击"加协作者"打开搜索
 * 多选弹层。当前用户以固定"我"chip 展示，不可移除。
 */
export function MemberPicker({
  users,
  value,
  onChange,
  currentUserId,
  disabled,
}: MemberPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const selectable = useMemo(
    () => users.filter((u) => u.id !== currentUserId),
    [users, currentUserId],
  )
  const selectedSet = useMemo(() => new Set(value), [value])
  const selectedUsers = useMemo(
    () => selectable.filter((u) => selectedSet.has(u.id)),
    [selectable, selectedSet],
  )
  const filtered = useMemo(() => {
    const lc = query.trim().toLowerCase()
    return lc
      ? selectable.filter((u) => displayName(u).toLowerCase().includes(lc) || u.username.toLowerCase().includes(lc))
      : selectable
  }, [selectable, query])

  const toggle = (id: string) => {
    if (selectedSet.has(id)) onChange(value.filter((x) => x !== id))
    else onChange([...value, id])
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] text-[hsl(var(--muted-foreground))]">协作成员</span>

      <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] text-[hsl(var(--foreground))]">
        我（创建者）
      </span>

      {selectedUsers.map((u) => (
        <span
          key={u.id}
          className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] text-[hsl(var(--foreground))]"
        >
          <Avatar user={u} size={14} />
          <span className="max-w-[140px] truncate">{displayName(u)}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => toggle(u.id)}
            title="移除成员"
            className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={10} />
          </button>
        </span>
      ))}

      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          disabled={disabled}
          className="inline-flex items-center gap-1 rounded-full border border-dashed border-[hsl(var(--border))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--foreground))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
        >
          <UserPlus size={11} />
          加协作者
        </PopoverTrigger>
        <PopoverContent align="start" className="swf-surface w-64 p-0">
          <div className="flex items-center gap-1.5 border-b border-[hsl(var(--border))] px-2.5 py-2">
            <Search size={13} className="text-[hsl(var(--muted-foreground))]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索用户名"
              className="w-full bg-transparent text-xs outline-none placeholder:text-[hsl(var(--muted-foreground))]"
            />
          </div>
          <div className="max-h-56 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[hsl(var(--muted-foreground))]">
                没有匹配的用户
              </div>
            ) : (
              filtered.map((u) => {
                const checked = selectedSet.has(u.id)
                return (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggle(u.id)}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))]"
                  >
                    <Avatar user={u} />
                    <span className="flex-1 truncate">{displayName(u)}</span>
                    {checked && (
                      <Check size={13} className="shrink-0 text-[hsl(var(--foreground))]" />
                    )}
                  </button>
                )
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
