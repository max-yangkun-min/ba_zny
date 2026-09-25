import { HoverRowActions } from "@/components/common/HoverRowActions"
import { apiFetch, useAuthStore } from "@/agent"
import { canManageMember, canRemoveMember } from "@/lib/chat-room-members"
import {
  addAgentMember,
  addUserMember,
  deleteRoomFile,
  listAgentCandidates,
  listRoomFiles,
  removeMember,
  renameMember,
  uploadRoomFile,
  type ChatRoomAgentCandidate,
  type ChatRoomMember,
} from "@/lib/chat-rooms-api"
import { Button } from "@blade-hq/ui/components/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Bot, FileText, Loader2, MonitorUp, Trash2, Upload, User } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { displayOf, formatSize, type DirectoryUser } from "./format"
import { MemberAvatar } from "./MemberAvatar"
import { MemberRow } from "./MemberRow"

export function MembersAndFilesPanel({
  roomId,
  members,
  createdBy,
  onOpenFile,
  onShare,
  onOpenMember,
}: {
  roomId: string
  members: ChatRoomMember[]
  createdBy: string
  /** 自己看一眼，不影响别人。 */
  onOpenFile: (name: string) => void
  /** 放上共享大屏，所有人跟着变。 */
  onShare: (name: string) => void
  onOpenMember: (memberId: string) => void
}) {
  const queryClient = useQueryClient()
  const currentUserId = useAuthStore((state) => state.user?.id)
  const [picking, setPicking] = useState<"user" | "agent" | null>(null)
  // 选中一个智能体之后先停在这里填昵称——同一个智能体在不同协同空间里可以叫
  // 不同名字，而且这个名字是加入时的快照，之后来源改名不影响它。
  const [pendingAgent, setPendingAgent] = useState<ChatRoomAgentCandidate | null>(null)
  const [nickname, setNickname] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)

  const { data: directory } = useQuery({
    queryKey: ["chat-rooms", "assignable-users"],
    queryFn: () => apiFetch<DirectoryUser[]>("/api/agent-board/assignable-users"),
    enabled: picking === "user",
  })
  // 智能体候选由服务端定范围（只有自己名下的、且不在房间里的），前端不过滤。
  const { data: agentCandidates } = useQuery({
    queryKey: ["chat-room", roomId, "agent-candidates"],
    queryFn: () => listAgentCandidates(roomId),
    enabled: picking === "agent",
  })
  const { data: files } = useQuery({
    queryKey: ["chat-room", roomId, "files"],
    queryFn: () => listRoomFiles(roomId),
  })

  const invalidateRoom = () =>
    queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })

  const add = useMutation({
    mutationFn: (userId: string) => addUserMember(roomId, userId),
    onSuccess: () => {
      setPicking(null)
      invalidateRoom()
    },
  })
  const addAgent = useMutation({
    mutationFn: ({ agentRef, nickname }: { agentRef: string; nickname: string }) =>
      addAgentMember(roomId, agentRef, nickname),
    onSuccess: () => {
      setPicking(null)
      setPendingAgent(null)
      setNickname("")
      invalidateRoom()
    },
  })
  const remove = useMutation({
    mutationFn: (memberId: string) => removeMember(roomId, memberId),
    onSuccess: invalidateRoom,
  })
  const rename = useMutation({
    mutationFn: ({ memberId, name }: { memberId: string; name: string }) =>
      renameMember(roomId, memberId, name),
    onSuccess: invalidateRoom,
  })
  const upload = useMutation({
    mutationFn: (file: File) => uploadRoomFile(roomId, file),
    onSuccess: invalidateRoom,
  })
  const removeFile = useMutation({
    mutationFn: (name: string) => deleteRoomFile(roomId, name),
    onSuccess: invalidateRoom,
  })

  const alreadyIn = useMemo(
    () => new Set(members.filter((m) => m.kind === "user").map((m) => m.owner_user_id)),
    [members],
  )
  const userCandidates = (directory ?? []).filter((u) => !alreadyIn.has(u.id))

  return (
    <div className="flex h-full min-h-0 flex-col border-l border-border">
      {/* 成员 */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-b border-border px-3 py-2 text-sm font-medium">
          成员 · {members.length}
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {members.map((member) => (
            <MemberRow
              key={member.id}
              member={member}
              isSelf={
                member.kind === "user" && member.owner_user_id === currentUserId
              }
              canManage={canManageMember(member, currentUserId, createdBy)}
              canRemove={canRemoveMember(member, currentUserId, createdBy)}
              onRename={(name) => rename.mutate({ memberId: member.id, name })}
              onRemove={() => remove.mutate(member.id)}
              renaming={rename.isPending}
              onOpen={
                member.kind === "agent" ? () => onOpenMember(member.id) : undefined
              }
            />
          ))}
        </ul>

        <div className="border-t border-border p-2">
          {picking === "user" ? (
            <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
              {userCandidates.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">没有可加的人了。</p>
              ) : (
                userCandidates.map((user) => (
                  <button
                    key={user.id}
                    type="button"
                    onClick={() => add.mutate(user.id)}
                    className="flex items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                  >
                    <MemberAvatar
                      name={displayOf(user)}
                      avatarUrl={user.avatar_url ?? undefined}
                      size={22}
                    />
                    <span className="truncate">{displayOf(user)}</span>
                  </button>
                ))
              )}
              <Button variant="ghost" size="sm" onClick={() => setPicking(null)}>
                取消
              </Button>
            </div>
          ) : picking === "agent" && pendingAgent ? (
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                if (addAgent.isPending) return
                addAgent.mutate({
                  agentRef: pendingAgent.agent_ref,
                  nickname: nickname.trim(),
                })
              }}
            >
              <div className="flex items-center gap-2 px-1">
                <MemberAvatar name={pendingAgent.name} icon={pendingAgent.icon} isAgent size={22} />
                <span className="truncate text-sm">{pendingAgent.name}</span>
              </div>
              <input
                // biome-ignore lint/a11y/noAutofocus: 这一步只为填昵称而存在，光标该已经在这里
                autoFocus
                value={nickname}
                onChange={(event) => setNickname(event.target.value)}
                maxLength={40}
                placeholder={`在这里叫什么（默认 ${pendingAgent.name}）`}
                className="rounded-md border border-border bg-background px-2 py-1.5 text-sm outline-none focus:border-primary"
              />
              <div className="flex gap-1.5">
                <Button type="submit" size="sm" className="flex-1" disabled={addAgent.isPending}>
                  {addAgent.isPending ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    "加入"
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPendingAgent(null)
                    setNickname("")
                  }}
                >
                  返回
                </Button>
              </div>
              {addAgent.isPending && (
                <p className="px-1 text-xs text-muted-foreground">正在准备运行环境</p>
              )}
            </form>
          ) : picking === "agent" ? (
            <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
              {(agentCandidates?.items ?? []).length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  你名下没有可加的智能体。
                </p>
              ) : (
                (agentCandidates?.items ?? []).map((candidate) => (
                  <button
                    key={candidate.agent_ref}
                    type="button"
                    onClick={() => setPendingAgent(candidate)}
                    className="flex items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                  >
                    <MemberAvatar name={candidate.name} icon={candidate.icon} isAgent size={22} />
                    <span className="truncate">{candidate.name}</span>
                  </button>
                ))
              )}
              <Button variant="ghost" size="sm" onClick={() => setPicking(null)}>
                取消
              </Button>
            </div>
          ) : (
            <div className="flex gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onClick={() => setPicking("user")}
              >
                <User size={13} />
                加人
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onClick={() => setPicking("agent")}
              >
                <Bot size={13} />
                加智能体
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* 协同文件 */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-border">
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
          <span className="flex-1 text-xs font-medium">协同文件</span>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="上传文件"
            disabled={upload.isPending}
          >
            {upload.isPending ? (
              <Loader2 size={14} className="animate-spin text-muted-foreground" />
            ) : (
              <Upload size={14} className="text-muted-foreground hover:text-foreground" />
            )}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) upload.mutate(file)
              // 清空，不然同一个文件选第二次不触发 change
              event.target.value = ""
            }}
          />
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {(files?.items ?? []).length === 0 ? (
            <p className="px-2 py-4 text-center text-[11px] text-muted-foreground">
              还没有文件。文件属于这个协同空间，谁都能取用。
            </p>
          ) : (
            (files?.items ?? []).map((file) => (
              <li
                key={file.name}
                // 悬停才出现的上屏/删除按钮浮在行尾（hover-row），不占文件名的宽度。
                className="hover-row flex items-center gap-1.5 rounded-md px-1.5 py-1 [--hover-row-surface:hsl(var(--background))] hover:bg-accent hover:[--hover-row-surface:hsl(var(--accent))]"
              >
                <FileText size={13} className="shrink-0 text-muted-foreground" />
                <button
                  type="button"
                  onClick={() => onOpenFile(file.name)}
                  className="flex min-w-0 flex-1 items-baseline gap-1.5 text-left"
                >
                  <span className="min-w-0 truncate text-xs">{file.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {formatSize(file.size)}
                  </span>
                </button>
                <HoverRowActions className="gap-1.5 pr-1.5">
                  <button
                    type="button"
                    onClick={() => onShare(file.name)}
                    aria-label={`把 ${file.name} 上屏给大家看`}
                    title="上屏给大家看"
                  >
                    <MonitorUp size={13} className="text-muted-foreground hover:text-foreground" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeFile.mutate(file.name)}
                    aria-label={`删除 ${file.name}`}
                  >
                    <Trash2 size={13} className="text-muted-foreground hover:text-destructive" />
                  </button>
                </HoverRowActions>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  )
}
