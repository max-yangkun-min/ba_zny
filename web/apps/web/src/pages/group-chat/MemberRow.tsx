import { HoverRowActions } from "@/components/common/HoverRowActions"
import { memberSubtitle } from "@/lib/chat-room-members"
import type { ChatRoomMember } from "@/lib/chat-rooms-api"
import { Pencil, Trash2 } from "lucide-react"
import { useState } from "react"
import { MemberAvatar } from "./MemberAvatar"

/**
 * 成员栏里的一行。
 *
 * 群内名（对话里用的那个）在上，原始名和归属在下——改过名之后还得认得出这本来
 * 是谁、算谁的。名字一样时不重复显示。
 */
export function MemberRow({
  member,
  isSelf,
  canManage,
  canRemove,
  renaming,
  onRename,
  onRemove,
  onOpen,
}: {
  member: ChatRoomMember
  isSelf: boolean
  canManage: boolean
  canRemove: boolean
  renaming: boolean
  onRename: (name: string) => void
  onRemove: () => void
  /** 点开看它在忙什么。只有智能体给这个入口——人没有"正在工作"这回事。 */
  onOpen?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(member.display_name)
  const subtitle = memberSubtitle(member)

  const submit = () => {
    const name = draft.trim()
    setEditing(false)
    if (name && name !== member.display_name) onRename(name)
    else setDraft(member.display_name)
  }

  if (editing) {
    return (
      <li className="flex items-center gap-2 px-2 py-1.5">
        <MemberAvatar
          name={member.display_name}
          avatarUrl={member.avatar_url}
          icon={member.icon}
          isAgent={member.kind === "agent"}
          size={26}
        />
        <div className="min-w-0 flex-1">
          <input
            // biome-ignore lint/a11y/noAutofocus: 点了改名，光标就该已经在这里
            autoFocus
            value={draft}
            maxLength={40}
            disabled={renaming}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={submit}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit()
              if (event.key === "Escape") {
                setDraft(member.display_name)
                setEditing(false)
              }
            }}
            placeholder="在这个空间里显示的名字"
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus:border-primary"
          />
          {/* 编辑态仍然显示原名：改的只是这个空间里的显示名，来源不动。
              把它藏起来会让人以为自己在改智能体本身的名字。 */}
          <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
        </div>
      </li>
    )
  }

  return (
    // 悬停才出现的改名/移除按钮浮在行尾（hover-row），不占名字的宽度。
    <li className="hover-row flex items-center gap-2 rounded-md px-2 py-1.5 [--hover-row-surface:hsl(var(--background))] hover:bg-accent hover:[--hover-row-surface:hsl(var(--accent))]">
      <MemberAvatar
        name={member.display_name}
        avatarUrl={member.avatar_url}
        icon={member.icon}
        isAgent={member.kind === "agent"}
        working={member.working}
        size={26}
      />
      <button
        type="button"
        onClick={onOpen}
        disabled={!onOpen}
        className="min-w-0 flex-1 text-left disabled:cursor-default"
      >
        <div className="flex items-baseline gap-1.5">
          <span className="truncate text-sm">{member.display_name}</span>
          {isSelf && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              自己
            </span>
          )}
        </div>
        <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
      </button>
      {(canManage || canRemove) && (
        <HoverRowActions className="gap-2 pr-2">
          {canManage && (
            <button
              type="button"
              onClick={() => {
                setDraft(member.display_name)
                setEditing(true)
              }}
              aria-label={`给 ${member.display_name} 改名`}
              title="改在这个空间里的名字"
            >
              <Pencil size={13} className="text-muted-foreground hover:text-foreground" />
            </button>
          )}
          {canRemove && (
            <button type="button" onClick={onRemove} aria-label={`移除 ${member.display_name}`}>
              <Trash2 size={13} className="text-muted-foreground hover:text-destructive" />
            </button>
          )}
        </HoverRowActions>
      )}
    </li>
  )
}
