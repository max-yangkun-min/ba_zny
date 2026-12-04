import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { chatGroupsApi, useSessionDetail, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Link } from "wouter"

export function SessionGroupBreadcrumb({ className = "" }: { className?: string }) {
  const groupsEnabled = useChatGroupsEnabled()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const groupId = useSessionDetail(activeSessionId)?.chat_group_id ?? null
  const groupQuery = useQuery({
    queryKey: ["chat-groups"],
    refetchOnWindowFocus: true,
    queryFn: chatGroupsApi.listChatGroups,
    enabled: groupsEnabled && Boolean(groupId),
  })
  const group = groupQuery.data?.find((item) => item.id === groupId)
  if (!groupsEnabled || !group) return null

  return (
    <nav
      aria-label="会话层级"
      className={`flex min-w-0 shrink items-center gap-1 text-[13px] text-muted-foreground ${className}`}
    >
      <Link href="/chat" className="shrink-0 transition-colors hover:text-foreground">
        工作空间
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
      <Link
        href={`/chat/groups/${group.id}`}
        className="max-w-[min(28vw,240px)] truncate transition-colors hover:text-foreground"
        aria-label={`返回工作空间：${group.name}`}
        title={`返回工作空间：${group.name}`}
      >
        {group.name}
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
    </nav>
  )
}
