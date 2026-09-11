import { chatGroupsApi, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Link } from "wouter"

/** Shows the owning chat group for group sessions and links back to it. */
export function SessionGroupBreadcrumb({ className = "" }: { className?: string }) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const groupId = useSessionStore((state) =>
    state.sessions.find((session) => session.id === activeSessionId)?.chat_group_id ?? null,
  )
  const groupQuery = useQuery({
    queryKey: ["chat-groups"],
    queryFn: chatGroupsApi.listChatGroups,
    enabled: Boolean(groupId),
  })
  const group = groupQuery.data?.find((item) => item.id === groupId)
  if (!group) return null

  return (
    <nav
      aria-label="会话层级"
      className={`flex min-w-0 shrink items-center gap-1 text-[13px] text-[hsl(var(--muted-foreground))] ${className}`}
    >
      <Link href="/chat" className="shrink-0 transition-colors hover:text-[hsl(var(--foreground))]">
        分组
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
      <Link
        href={`/chat/groups/${group.id}`}
        className="max-w-[min(28vw,240px)] truncate transition-colors hover:text-[hsl(var(--foreground))]"
        aria-label={`返回分组：${group.name}`}
        title={`返回分组：${group.name}`}
      >
        {group.name}
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
    </nav>
  )
}
