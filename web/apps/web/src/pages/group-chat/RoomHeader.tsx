import type { ChatRoomDetail } from "@/lib/chat-rooms-api"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Settings, Trash2 } from "lucide-react"
import { type ReactNode, useState } from "react"

/**
 * 标题栏：改名、调智能体连续发言上限、删除。
 *
 * 上限放在这里是因为它和这个空间怎么用直接相关——纯人讨论几乎碰不到，全靠智能体
 * 轮转的推演一轮就四五条，撞上了要能就地调，而不是去某个设置页翻。
 */
export function RoomHeader({
  room,
  onRename,
  onLimitChange,
  onDelete,
  actions,
}: {
  room: ChatRoomDetail
  onRename: (name: string) => void
  onLimitChange: (limit: number) => void
  onDelete: () => void
  /** 排在设置按钮前面的额外按钮：手机宽度下用来拉出公屏、成员与文件。 */
  actions?: ReactNode
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(room.name)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const requestDelete = async () => {
    const confirmed = await confirm({
      title: `删除协同空间“${room.name}”？`,
      description: "所有成员都会失去这个空间，里面的消息和文件会一起删除，无法恢复。",
      confirmText: "删除",
      destructive: true,
    })
    if (confirmed) onDelete()
  }

  const submit = () => {
    const name = draft.trim()
    setEditing(false)
    if (name && name !== room.name) onRename(name)
    else setDraft(room.name)
  }

  return (
    <header className="flex items-center gap-2 border-b border-border px-3 py-2">
      {editing ? (
        <input
          // biome-ignore lint/a11y/noAutofocus: 点了标题，光标就该在这里
          autoFocus
          value={draft}
          maxLength={64}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={submit}
          onKeyDown={(event) => {
            if (event.key === "Enter") submit()
            if (event.key === "Escape") {
              setDraft(room.name)
              setEditing(false)
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-0.5 text-sm outline-none focus:border-primary"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setDraft(room.name)
            setEditing(true)
          }}
          title="点一下改名字"
          className="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left text-sm font-medium hover:bg-accent"
        >
          {room.name}
        </button>
      )}

      {actions}

      <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="协同空间设置"
            className={`shrink-0 ${room.agent_paused ? "text-amber-600" : "text-muted-foreground hover:text-foreground"}`}
          >
            <Settings size={14} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 p-3">
          <label
            htmlFor="agent-turn-limit"
            className="block text-xs font-medium"
          >
            智能体连续发言上限
          </label>
          <p className="mt-1 text-xs text-muted-foreground">
            自上一条人说的话之后，智能体最多连着发这么多条，到顶就暂停自动唤醒，
            等人开口。防的是几个智能体互相接话停不下来。
          </p>
          <input
            id="agent-turn-limit"
            type="number"
            min={1}
            max={500}
            defaultValue={room.agent_turn_limit}
            onBlur={(event) => {
              const next = Number(event.target.value)
              if (Number.isFinite(next) && next !== room.agent_turn_limit) {
                onLimitChange(Math.max(1, Math.min(500, Math.round(next))))
              }
            }}
            className="mt-2 w-24 rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus:border-primary"
          />
          {room.agent_messages_since_human !== null && (
            <p className="mt-2 text-xs text-muted-foreground">
              当前已连续 {room.agent_messages_since_human} 条
              {room.agent_paused ? "（已暂停）" : ""}
            </p>
          )}
        </PopoverContent>
      </Popover>

      <button type="button" onClick={() => void requestDelete()} aria-label="删除协同空间">
        <Trash2 size={14} className="shrink-0 text-muted-foreground hover:text-destructive" />
      </button>
      {confirmDialog}
    </header>
  )
}
