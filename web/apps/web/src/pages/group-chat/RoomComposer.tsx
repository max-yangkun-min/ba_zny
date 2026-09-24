import { Button } from "@blade-hq/ui/components/button"
import {
  findMentionQuery,
  matchesMentionQuery,
  pruneMentions,
  type MentionRef,
  type PickedMention,
} from "@/lib/chat-room-mentions"
import type { ChatRoomMember } from "@/lib/chat-rooms-api"
import { Loader2, Send } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { MemberAvatar } from "./MemberAvatar"

// ---------------------------------------------------------------------------
// 输入框：@ 选人
// ---------------------------------------------------------------------------

export function RoomComposer({
  members,
  disabled,
  onSend,
}: {
  members: ChatRoomMember[]
  disabled: boolean
  onSend: (text: string, mentions: MentionRef[]) => void
}) {
  const [draft, setDraft] = useState("")
  const [picked, setPicked] = useState<PickedMention[]>([])
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const candidates = useMemo(() => {
    if (!mention) return []
    return members.filter((m) => matchesMentionQuery(m.display_name, mention.query))
  }, [members, mention])

  const refresh = (text: string, caret: number) => {
    const found = findMentionQuery(text, caret)
    setMention(found)
    setActive(0)
  }

  const choose = (member: ChatRoomMember) => {
    if (!mention) return
    const input = inputRef.current
    const caret = input?.selectionStart ?? draft.length
    const next = `${draft.slice(0, mention.start)}@${member.display_name} ${draft.slice(caret)}`
    setDraft(next)
    setPicked((prev) => [
      ...prev,
      { ref: { kind: member.kind, member_id: member.id }, label: member.display_name },
    ])
    setMention(null)
    requestAnimationFrame(() => {
      const pos = mention.start + member.display_name.length + 2
      input?.focus()
      input?.setSelectionRange(pos, pos)
    })
  }

  const submit = () => {
    const text = draft.trim()
    if (!text || disabled) return
    onSend(text, pruneMentions(text, picked))
    setDraft("")
    setPicked([])
    setMention(null)
  }

  return (
    <div className="relative border-t border-border">
      {mention && candidates.length > 0 && (
        <ul className="absolute bottom-full left-3 mb-1 max-h-56 w-64 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md">
          {candidates.map((member, index) => (
            <li key={member.id}>
              <button
                type="button"
                onMouseDown={(event) => {
                  // mousedown 而不是 click：click 之前输入框已经失焦，光标位置就没了。
                  event.preventDefault()
                  choose(member)
                }}
                onMouseEnter={() => setActive(index)}
                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm ${
                  index === active ? "bg-accent" : ""
                }`}
              >
                <MemberAvatar
                  name={member.display_name}
                  avatarUrl={member.avatar_url}
                  icon={member.icon}
                  isAgent={member.kind === "agent"}
                  size={20}
                />
                <span className="truncate">{member.display_name}</span>
                {member.kind === "agent" && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    智能体
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      <form
        className="flex items-end gap-2 p-3"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <textarea
          ref={inputRef}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            refresh(event.target.value, event.target.selectionStart ?? 0)
          }}
          onClick={(event) =>
            refresh(draft, event.currentTarget.selectionStart ?? 0)
          }
          onBlur={() => setMention(null)}
          onKeyDown={(event) => {
            if (mention && candidates.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault()
                setActive((i) => (i + 1) % candidates.length)
                return
              }
              if (event.key === "ArrowUp") {
                event.preventDefault()
                setActive((i) => (i - 1 + candidates.length) % candidates.length)
                return
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault()
                choose(candidates[active])
                return
              }
              if (event.key === "Escape") {
                event.preventDefault()
                setMention(null)
                return
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              submit()
            }
          }}
          rows={2}
          placeholder="说点什么，@ 可以叫人或智能体，Enter 发送"
          className="flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary"
        />
        <Button type="submit" disabled={!draft.trim() || disabled}>
          {disabled ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
        </Button>
      </form>
    </div>
  )
}
