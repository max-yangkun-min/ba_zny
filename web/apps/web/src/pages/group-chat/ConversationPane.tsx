import { useAuthStore } from "@/agent"
import type { MentionRef } from "@/lib/chat-room-mentions"
import {
  latestSeq,
  sendMessage,
  type ChatRoomMember,
  type ChatRoomMessage,
} from "@/lib/chat-rooms-api"
import { useMutation } from "@tanstack/react-query"
import { FileText } from "lucide-react"
import { useEffect, useRef } from "react"
import { formatSize, timeOf } from "./format"
import { MemberAvatar } from "./MemberAvatar"
import { MessageText } from "./MessageText"
import { RoomComposer } from "./RoomComposer"
import { useRoomMessages } from "./useRoomMessages"

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

export function ConversationPane({
  roomId,
  members,
  paused,
  onOpenFile,
  onMessages,
}: {
  roomId: string
  members: ChatRoomMember[]
  /** 智能体已连续发言到上限，暂停自动唤醒。 */
  paused: boolean
  onOpenFile: (name: string) => void
  /** 把消息交给上层：成员详情要按作者筛它做过什么，不必再拉一次。 */
  onMessages: (messages: ChatRoomMessage[]) => void
}) {
  const { messages, applyIncoming } = useRoomMessages(roomId)
  const currentUserId = useAuthStore((state) => state.user?.id)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    onMessages(messages)
  }, [messages, onMessages])

  const lastSeq = latestSeq(messages)
  useEffect(() => {
    if (lastSeq === 0) return
    bottomRef.current?.scrollIntoView({ block: "end" })
  }, [lastSeq])

  const send = useMutation({
    mutationFn: (payload: { text: string; mentions: MentionRef[] }) =>
      sendMessage(roomId, payload),
    onSuccess: (message) => applyIncoming([message]),
  })

  return (
    <div className="flex h-full min-h-0 flex-col">
      {paused && (
        // 不做成一条消息：它是个状态，会自己解除。做成消息就得考虑谁是作者、
        // 解除之后那条要不要撤回。
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
          智能体已连续发言到上限，暂停自动唤醒。你说一句话就会继续；也可以在标题栏
          调高上限。
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <p className="py-12 text-center text-xs text-muted-foreground">
            还没有人说话。
          </p>
        ) : (
          <ul className="flex flex-col gap-3.5">
            {messages.map((message) => (
              <li key={message.id} className="flex gap-2.5">
                <MemberAvatar
                  name={message.author.display_name}
                  avatarUrl={message.author.avatar_url}
                  icon={message.author.icon}
                  isAgent={message.author.kind === "agent"}
                  size={26}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-xs font-medium">
                      {message.author.display_name}
                    </span>
                    {message.author.kind === "user" &&
                      message.author.owner_user_id === currentUserId && (
                        <span className="rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
                          自己
                        </span>
                      )}
                    {message.author.kind === "agent" && (
                      <span className="rounded bg-violet-100 px-1 py-px text-[10px] text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">
                        智能体
                      </span>
                    )}
                    <span className="text-[11px] text-muted-foreground">
                      {timeOf(message.created_at)}
                    </span>
                  </div>
                  {message.text && (
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-[22px]">
                      <MessageText
                        text={message.text}
                        mentions={message.mentions}
                      />
                    </p>
                  )}
                  {message.attachments.map((attachment) => (
                    <button
                      key={attachment.name}
                      type="button"
                      onClick={() => onOpenFile(attachment.name)}
                      className="mt-1 flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-left text-xs hover:bg-accent"
                    >
                      <FileText size={13} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">{attachment.name}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {formatSize(attachment.size)}
                      </span>
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
        <div ref={bottomRef} />
      </div>

      <RoomComposer
        members={members}
        disabled={send.isPending}
        onSend={(text, mentions) => send.mutate({ text, mentions })}
      />
    </div>
  )
}
