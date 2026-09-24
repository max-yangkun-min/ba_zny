import { memberSubtitle } from "@/lib/chat-room-members"
import type { ChatRoomMember, ChatRoomMessage } from "@/lib/chat-rooms-api"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { FileText } from "lucide-react"
import { timeOf } from "./format"
import { MemberAvatar } from "./MemberAvatar"

/**
 * 点开一个智能体：它这会儿在干什么、在这个空间里做过什么。
 *
 * 只用协同空间自己有的数据（成员状态 + 它的发言与产出）——**不打开它的会话**。
 * 协同空间只记录谁说了什么，它的工具调用和思考过程不往这里同步，这个 dialog
 * 也不该成为绕过那条边界的后门。
 */
export function MemberDetailDialog({
  member,
  messages,
  onOpenFile,
  onClose,
}: {
  member: ChatRoomMember
  messages: ChatRoomMessage[]
  onOpenFile: (name: string) => void
  onClose: () => void
}) {
  const own = messages.filter((m) => m.author.member_id === member.id)
  const outputs = own.flatMap((m) =>
    m.attachments.map((a) => ({ seq: m.seq, name: a.name })),
  )

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogTitle className="flex items-center gap-2">
          <MemberAvatar
            name={member.display_name}
            avatarUrl={member.avatar_url}
            icon={member.icon}
            isAgent={member.kind === "agent"}
            working={member.working}
            size={28}
          />
          <span className="truncate">{member.display_name}</span>
        </DialogTitle>

        <div className="text-sm text-muted-foreground">
          {memberSubtitle(member)}
        </div>

        <div className="mt-2 rounded-md border border-border px-3 py-2 text-sm">
          {member.working ? (
            <span className="flex items-center gap-2">
              <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
              正在工作
            </span>
          ) : (
            <span className="text-muted-foreground">空闲</span>
          )}
        </div>

        <div className="mt-3 min-h-0 max-h-64 overflow-y-auto">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            它在这个空间里做过的事
          </div>
          {own.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              还没说过话。
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {own.slice(-20).map((message) => (
                <li key={message.id} className="text-sm">
                  <span className="mr-2 text-xs text-muted-foreground">
                    {timeOf(message.created_at)}
                  </span>
                  {message.text || (
                    <span className="text-muted-foreground">（发了文件）</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {outputs.length > 0 && (
            <>
              <div className="mb-1 mt-3 text-xs font-medium text-muted-foreground">
                它交的东西
              </div>
              <ul className="flex flex-col gap-1">
                {outputs.map((output) => (
                  <li key={`${output.seq}-${output.name}`}>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenFile(output.name)
                        onClose()
                      }}
                      className="flex w-full items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left text-sm hover:bg-accent"
                    >
                      <FileText size={13} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">{output.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
