import { apiFetch, chatGroupsApi, useAuthStore } from "@/agent"
import type { ChatGroupMember, ChatGroupRole } from "@blade-hq/agent-client/internal"
import { Button } from "@blade-hq/ui/composites/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Users } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { memberName, topicButtonClass, topicInputClass, topicMembersKey, topicRoleName } from "./topic-utils"

interface Colleague {
  id: string
  username: string
  display_name?: string | null
}
const colleagueName = (person: Colleague) => person.display_name || person.username || person.id

export function TopicMembers({
  groupId,
  memberRole,
  memberCount,
}: { groupId: string; memberRole: ChatGroupRole; memberCount: number }) {
  const [open, setOpen] = useState(false)
  const members = useQuery({
    queryKey: topicMembersKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listMembers(groupId),
  })
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label="协作者">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <Users size={17} />
          协作者
        </h2>
        <Button className="text-sm text-muted-foreground hover:text-foreground" onClick={() => setOpen(true)}>
          {memberRole === "owner" ? "管理" : "查看"}
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <div className="flex -space-x-2">
          {members.data?.slice(0, 5).map((member) => (
            <span
              key={member.user_id}
              title={`${memberName(member)} · ${topicRoleName[member.role]}`}
              className="grid size-8 place-items-center rounded-full border-2 border-card bg-muted text-xs font-medium"
            >
              {memberName(member).slice(0, 1)}
            </span>
          ))}
        </div>
        <span className="text-sm text-secondary-foreground">{memberCount} 位协作者</span>
      </div>
      {members.isError ? <p className="text-xs text-destructive">协作者加载失败</p> : null}
      {open ? (
        <TopicMembersDialog groupId={groupId} memberRole={memberRole} onClose={() => setOpen(false)} />
      ) : null}
    </section>
  )
}

export function TopicMembersDialog({
  groupId,
  memberRole,
  onClose,
}: { groupId: string; memberRole: ChatGroupRole; onClose: () => void }) {
  const userId = useAuthStore((state) => state.user?.id)
  const queryClient = useQueryClient()
  const [search, setSearch] = useState("")
  const [inviteRole, setInviteRole] = useState<"editor" | "viewer">("editor")
  const [removing, setRemoving] = useState<ChatGroupMember | null>(null)
  const members = useQuery({
    queryKey: topicMembersKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listMembers(groupId),
  })
  const directory = useQuery({
    queryKey: ["chat-groups", "assignable-users"],
    refetchOnWindowFocus: true,
    queryFn: () => apiFetch<Colleague[]>("/api/agent-board/assignable-users"),
    enabled: memberRole === "owner",
    retry: false,
  })
  const change = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSuccess: async () => {
      setRemoving(null)
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "修改失败，请重试"),
  })
  const candidates = (directory.data ?? []).filter(
    (person) =>
      !members.data?.some((member) => member.user_id === person.id) &&
      colleagueName(person).toLocaleLowerCase().includes(search.toLocaleLowerCase()),
  )
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !change.isPending) onClose()
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>工作空间协作者</DialogTitle>
          <DialogDescription>共享介绍、任务和资产。每个人的对话只有自己可见。</DialogDescription>
        </DialogHeader>
        {members.isPending ? (
          <Loader2 className="animate-spin" />
        ) : members.isError ? (
          <div role="alert">
            <p>协作者加载失败</p>
            <Button className={topicButtonClass} onClick={() => void members.refetch()}>
              重试
            </Button>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {members.data.map((member) => (
              <li key={member.user_id} className="flex items-center gap-3 py-3">
                <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-sm">
                  {memberName(member).slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm">
                  {memberName(member)}
                  {member.user_id === userId ? "（我）" : ""}
                </span>
                {memberRole === "owner" && member.role !== "owner" ? (
                  <>
                    <select
                      aria-label={`${memberName(member)}的角色`}
                      className="rounded border border-border bg-background p-1 text-sm"
                      value={member.role}
                      disabled={change.isPending}
                      onChange={(event) =>
                        change.mutate(() =>
                          chatGroupsApi.updateMember(
                            groupId,
                            member.user_id,
                            event.target.value as "editor" | "viewer",
                          ),
                        )
                      }
                    >
                      <option value="editor">可编辑</option>
                      <option value="viewer">只读</option>
                    </select>
                    <Button
                      className="text-sm text-destructive disabled:opacity-50"
                      disabled={change.isPending}
                      onClick={() => setRemoving(member)}
                    >
                      移除
                    </Button>
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">{topicRoleName[member.role]}</span>
                )}
              </li>
            ))}
          </ul>
        )}
        {removing ? (
          <div className="space-y-3 rounded-md border border-border p-3" role="alert">
            <p className="text-sm">移除 {memberName(removing)}？对方的对话会保留并解除工作空间关联。</p>
            <div className="flex justify-end gap-2">
              <Button
                className={topicButtonClass}
                disabled={change.isPending}
                onClick={() => setRemoving(null)}
              >
                取消
              </Button>
              <Button
                className={topicButtonClass}
                disabled={change.isPending}
                onClick={() => change.mutate(() => chatGroupsApi.removeMember(groupId, removing.user_id))}
              >
                {change.isPending ? "移除中…" : "确认移除"}
              </Button>
            </div>
          </div>
        ) : null}
        {memberRole === "owner" ? (
          <section className="space-y-3 border-t border-border pt-4">
            <h3 className="font-medium">邀请同事</h3>
            <div className="flex gap-2">
              <input
                aria-label="按姓名搜索同事"
                placeholder="按姓名搜索同事"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className={topicInputClass}
              />
              <select
                aria-label="邀请角色"
                value={inviteRole}
                onChange={(event) => setInviteRole(event.target.value as "editor" | "viewer")}
                className="rounded-md border border-border bg-background px-2 text-sm"
              >
                <option value="editor">可编辑</option>
                <option value="viewer">只读</option>
              </select>
            </div>
            {directory.isPending ? (
              <p className="text-sm text-muted-foreground">加载同事列表中…</p>
            ) : directory.isError ? (
              <div role="alert" className="space-y-2">
                <p className="text-sm text-destructive">暂时无法加载同事列表，请重试</p>
                <Button className={topicButtonClass} onClick={() => void directory.refetch()}>
                  重试
                </Button>
              </div>
            ) : members.isSuccess ? (
              candidates.length ? (
                <ul className="max-h-48 overflow-y-auto">
                  {candidates.map((person) => (
                    <li key={person.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                      <span className="truncate">{colleagueName(person)}</span>
                      <Button
                        className={topicButtonClass}
                        disabled={change.isPending}
                        onClick={() =>
                          change.mutate(() => chatGroupsApi.addMembers(groupId, [person.id], inviteRole))
                        }
                      >
                        邀请
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">没有匹配的同事</p>
              )
            ) : null}
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
