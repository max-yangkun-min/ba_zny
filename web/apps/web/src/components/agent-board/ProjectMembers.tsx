import { apiFetchResponse } from "@/agent"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Search, UserPlus, X } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"

const API = "/api/agent-board"

interface ProjectMember {
  user_id: string
  role: "owner" | "member"
  username: string
  display_name?: string | null
  avatar_url: string | null
  added_at: string
}

interface AssignableUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
}

function memberLabel(m: { display_name?: string | null; username: string }): string {
  return m.display_name?.trim() || m.username
}

async function fetchMembers(projectId: number): Promise<ProjectMember[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/members`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as ProjectMember[]) : []
}

async function fetchAssignableUsers(): Promise<AssignableUser[]> {
  const resp = await apiFetchResponse(`${API}/assignable-users`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as AssignableUser[]) : []
}

async function addMember(projectId: number, userId: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/members`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: userId }),
  })
  if (!resp.ok) throw new Error("添加成员失败")
}

async function removeMember(projectId: number, userId: string): Promise<void> {
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/members/${userId}`,
    { method: "DELETE" },
  )
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "移除成员失败" }))
    throw new Error(body.detail ?? "移除成员失败")
  }
}

function initial(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?"
}

function Avatar({
  username,
  avatarUrl,
  size = 22,
}: {
  username: string
  avatarUrl: string | null
  size?: number
}) {
  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={username}
        className="rounded-full object-cover ring-2 ring-[hsl(var(--background))]"
        style={{ width: size, height: size }}
      />
    )
  }
  return (
    <span
      className="flex items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[10px] font-medium text-[hsl(var(--muted-foreground))] ring-2 ring-[hsl(var(--background))]"
      style={{ width: size, height: size }}
    >
      {initial(username)}
    </span>
  )
}

/**
 * 项目内成员管理：头像组展示全部成员，点击打开管理弹层。任意成员可加人，
 * 仅创建者（owner）可移除其他成员，创建者本人不可移除。
 */
export function ProjectMembers({
  projectId,
  currentUserId,
}: {
  projectId: number
  currentUserId?: string
}) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [busy, setBusy] = useState(false)

  const membersQuery = useQuery({
    queryKey: ["agent-board", "members", projectId],
    queryFn: () => fetchMembers(projectId),
  })
  const usersQuery = useQuery({
    queryKey: ["agent-board", "assignable-users"],
    queryFn: fetchAssignableUsers,
    staleTime: 60_000,
    enabled: open,
  })

  const members = membersQuery.data ?? []
  const memberIds = useMemo(() => new Set(members.map((m) => m.user_id)), [members])
  const iAmOwner = members.some(
    (m) => m.user_id === currentUserId && m.role === "owner",
  )

  const candidates = useMemo(() => {
    const users = usersQuery.data ?? []
    const lc = query.trim().toLowerCase()
    return users.filter(
      (u) => !lc || memberLabel(u).toLowerCase().includes(lc) || u.username.toLowerCase().includes(lc),
    )
  }, [usersQuery.data, query])

  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: ["agent-board", "members", projectId],
    })

  const onToggle = async (user: AssignableUser) => {
    if (busy) return
    setBusy(true)
    try {
      if (memberIds.has(user.id)) {
        await removeMember(projectId, user.id)
      } else {
        await addMember(projectId, user.id)
      }
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败")
    } finally {
      setBusy(false)
    }
  }

  const visible = members.slice(0, 5)
  const overflow = members.length - visible.length

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        title="项目成员"
        className="flex shrink-0 items-center rounded-full px-1 py-0.5 transition-colors hover:bg-[hsl(var(--muted))]"
      >
        <span className="flex items-center -space-x-1.5">
          {visible.map((m) => (
            <Avatar key={m.user_id} username={memberLabel(m)} avatarUrl={m.avatar_url} />
          ))}
          {overflow > 0 && (
            <span className="flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[10px] font-medium text-[hsl(var(--muted-foreground))] ring-2 ring-[hsl(var(--background))]">
              +{overflow}
            </span>
          )}
        </span>
        <UserPlus size={14} className="ml-1 text-[hsl(var(--muted-foreground))]" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0">
        <div className="border-b border-[hsl(var(--border))] px-3 py-2">
          <div className="text-xs font-semibold text-[hsl(var(--foreground))]">
            项目成员（{members.length}）
          </div>
          <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            成员都能查看项目；{iAmOwner ? "你可以添加或移除成员" : "仅创建者可移除成员"}
          </div>
        </div>

        <div className="max-h-40 overflow-y-auto py-1">
          {members.map((m) => (
            <div
              key={m.user_id}
              className="flex items-center gap-2 px-3 py-1.5 text-xs"
            >
              <Avatar username={memberLabel(m)} avatarUrl={m.avatar_url} size={20} />
              <span className="flex-1 truncate">{memberLabel(m)}</span>
              {m.role === "owner" ? (
                <span className="rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                  创建者
                </span>
              ) : iAmOwner ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onToggle({ id: m.user_id, username: m.username, avatar_url: m.avatar_url })}
                  title="移除成员"
                  className="flex h-4 w-4 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          ))}
        </div>

        <div className="border-t border-[hsl(var(--border))]">
          <div className="flex items-center gap-1.5 px-3 py-2">
            <Search size={14} className="text-[hsl(var(--muted-foreground))]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索用户名添加协作者"
              className="w-full bg-transparent text-xs outline-none placeholder:text-[hsl(var(--muted-foreground))]"
            />
          </div>
          <div className="max-h-40 overflow-y-auto pb-1">
            {candidates.map((u) => {
              const isMember = memberIds.has(u.id)
              return (
                <button
                  key={u.id}
                  type="button"
                  disabled={busy}
                  onClick={() => onToggle(u)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                >
                  <Avatar username={memberLabel(u)} avatarUrl={u.avatar_url} size={20} />
                  <span className="flex-1 truncate">{memberLabel(u)}</span>
                  {isMember && (
                    <Check size={14} className="shrink-0 text-[hsl(var(--foreground))]" />
                  )}
                </button>
              )
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * 面板版成员管理（用于 chat 页右侧「成员」tab）：常驻展示成员列表 + 内联搜索添加，
 * 与头像组弹层共用同一套 API 与展示逻辑。
 */
export function ProjectMembersPanel({
  projectId,
  currentUserId,
}: {
  projectId: number
  currentUserId?: string
}) {
  const queryClient = useQueryClient()
  const [query, setQuery] = useState("")
  const [focused, setFocused] = useState(false)
  const [busy, setBusy] = useState(false)

  const membersQuery = useQuery({
    queryKey: ["agent-board", "members", projectId],
    queryFn: () => fetchMembers(projectId),
  })
  const usersQuery = useQuery({
    queryKey: ["agent-board", "assignable-users"],
    queryFn: fetchAssignableUsers,
    staleTime: 60_000,
    enabled: focused,
  })
  const showSuggestions = focused && query.trim().length > 0

  const members = membersQuery.data ?? []
  const memberIds = useMemo(() => new Set(members.map((m) => m.user_id)), [members])
  const iAmOwner = members.some(
    (m) => m.user_id === currentUserId && m.role === "owner",
  )
  const candidates = useMemo(() => {
    const users = usersQuery.data ?? []
    const lc = query.trim().toLowerCase()
    return users.filter(
      (u) => !lc || memberLabel(u).toLowerCase().includes(lc) || u.username.toLowerCase().includes(lc),
    )
  }, [usersQuery.data, query])

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["agent-board", "members", projectId] })

  const onToggle = async (user: AssignableUser) => {
    if (busy) return
    setBusy(true)
    try {
      if (memberIds.has(user.id)) await removeMember(projectId, user.id)
      else await addMember(projectId, user.id)
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <div className="shrink-0 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold">项目成员（{members.length}）</div>
            <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
              成员都能查看项目；{iAmOwner ? "你可以添加或移除成员" : "仅创建者可移除成员"}
            </div>
          </div>
          <div className="relative w-64 shrink-0">
            <div className="flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 py-2">
              <Search size={14} className="text-[hsl(var(--muted-foreground))]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                placeholder="搜索姓名或用户名添加协作者"
                className="w-full bg-transparent text-xs outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
            </div>
            {showSuggestions ? (
              <div className="absolute right-0 top-full z-10 mt-1 max-h-72 w-full space-y-0.5 overflow-y-auto rounded-[8px] border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-[var(--swf-shadow-overlay)]">
                {candidates.length === 0 ? (
                  <div className="px-2.5 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                    没有匹配的用户
                  </div>
                ) : (
                  candidates.map((u) => {
                    const isMember = memberIds.has(u.id)
                    return (
                      <button
                        key={u.id}
                        type="button"
                        disabled={busy}
                        // 用 mousedown 阻止输入框先失焦，保证候选点击能触发
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onToggle(u)}
                        className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                      >
                        <Avatar username={memberLabel(u)} avatarUrl={u.avatar_url} size={22} />
                        <span className="flex-1 truncate">{memberLabel(u)}</span>
                        {isMember ? (
                          <Check size={14} className="shrink-0 text-[hsl(var(--foreground))]" />
                        ) : (
                          <UserPlus size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                        )}
                      </button>
                    )
                  })
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="mb-1.5 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
          当前成员
        </div>
        <div className="space-y-1">
          {members.map((m) => (
            <div
              key={m.user_id}
              className="flex items-center gap-2 rounded-[8px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs"
            >
              <Avatar username={memberLabel(m)} avatarUrl={m.avatar_url} size={22} />
              <span className="flex-1 truncate">{memberLabel(m)}</span>
              {m.role === "owner" ? (
                <span className="rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                  创建者
                </span>
              ) : iAmOwner ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    onToggle({ id: m.user_id, username: m.username, avatar_url: m.avatar_url })
                  }
                  title="移除成员"
                  className="flex h-5 w-5 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
