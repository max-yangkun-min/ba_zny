/**
 * 协同。
 *
 * `/group-chat` 房间列表，`/group-chat/:roomId` 房间内。
 *
 * 房间只显示谁说了什么——智能体的工具调用和思考留在它自己的运行现场，不往这里
 * 同步。见 docs/specs/260901-chat-rooms/design.md。
 */
import { apiFetch, getAuthedUrl, getSocket, useAuthStore } from "@/agent"
import { RoomFilePreview } from "@/components/chat-room/RoomFilePreview"
import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { resolveAgentIcon } from "@/lib/agent-icons"
import {
  canManageMember,
  canRemoveMember,
  memberSubtitle,
} from "@/lib/chat-room-members"
import { splitMentionSegments } from "@/lib/chat-room-message-text"
import {
  INITIAL_TABS,
  PUBLIC_TAB,
  closeTab,
  dropMissingTabs,
  openTab,
  type TabState,
} from "@/lib/chat-room-tabs"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  findMentionQuery,
  matchesMentionQuery,
  pruneMentions,
  type MentionRef,
  type PickedMention,
} from "@/lib/chat-room-mentions"
import {
  addAgentMember,
  addUserMember,
  deleteRoomFile,
  createRoom,
  deleteRoom,
  getRoom,
  latestSeq,
  listAgentCandidates,
  listMessages,
  listRoomFiles,
  listRooms,
  mergeMessages,
  removeMember,
  renameMember,
  roomFileUrl,
  sendMessage,
  uploadRoomFile,
  type ChatRoomAgentCandidate,
  type RoomStage,
  showOnStage,
  updateRoom,
  type ChatRoomDetail,
  type ChatRoomMember,
  type ChatRoomMention,
  type ChatRoomMessage,
} from "@/lib/chat-rooms-api"
import { ResizeHandle } from "@/components/layout/ResizeHandle"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Panel, PanelGroup, type ImperativePanelHandle } from "react-resizable-panels"
import {
  Bot,
  FileText,
  Loader2,
  Monitor,
  MonitorUp,
  Pencil,
  PanelLeft,
  Plus,
  Send,
  Settings,
  Trash2,
  Upload,
  User,
  Users,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"

interface DirectoryUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url?: string | null
}

function displayOf(user: DirectoryUser): string {
  return (user.display_name || "").trim() || user.username || user.id
}

function timeOf(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

function MemberAvatar({
  name,
  avatarUrl,
  icon,
  isAgent,
  working = false,
  size = 32,
}: {
  name: string
  /** 图片地址。**只接受 URL**——智能体配的图标名走 `icon`。 */
  avatarUrl?: string
  /** 智能体的预设图标名（sparkles / briefcase…）。 */
  icon?: string
  isAgent?: boolean
  /** 干活中：头像右下角一盏呼吸灯。 */
  working?: boolean
  size?: number
}) {
  const badge = working ? (
    <span
      className="absolute -bottom-0.5 -right-0.5 rounded-full bg-background p-[1px]"
      title="正在工作"
    >
      <span className="block h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
    </span>
  ) : null

  if (avatarUrl) {
    return (
      <span className="relative shrink-0" style={{ width: size, height: size }}>
        <img
          src={avatarUrl}
          alt={name}
          className="h-full w-full rounded-full object-cover"
        />
        {badge}
      </span>
    )
  }
  // 智能体按它配置的图标渲染；名字认不出来（老数据、手填的）退回 Bot。
  const Icon = isAgent ? resolveAgentIcon(icon) : null
  return (
    <div
      className={`relative flex shrink-0 items-center justify-center rounded-full text-[11px] font-medium ${
        isAgent
          ? "bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
          : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200"
      }`}
      style={{ width: size, height: size }}
    >
      {Icon ? <Icon size={size * 0.55} /> : name.slice(0, 1) || "?"}
      {badge}
    </div>
  )
}
// ---------------------------------------------------------------------------
// 输入框：@ 选人
// ---------------------------------------------------------------------------

function RoomComposer({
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

// ---------------------------------------------------------------------------
// 左栏：房间列表
// ---------------------------------------------------------------------------

function RoomListPanel({ currentRoomId }: { currentRoomId?: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [name, setName] = useState("")

  const { data, isLoading } = useQuery({ queryKey: ["chat-rooms"], queryFn: listRooms })
  const create = useMutation({
    mutationFn: (roomName: string) => createRoom(roomName),
    onSuccess: (room) => {
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
      setName("")
      navigate(`/group-chat/${room.id}`)
    },
  })

  const rooms = data?.items ?? []

  return (
    // 底色、边框、hover/active 都走 sidebar 那组 token，和 /chat 的侧栏是同一套；
    // 写死颜色的话换主题时只有这一块不跟着变。
    <div className="flex h-full min-h-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground">
      <div className="p-2">
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = name.trim()
            if (trimmed && !create.isPending) create.mutate(trimmed)
          }}
        >
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="新建协同空间"
            maxLength={64}
            className="min-w-0 flex-1 rounded-[8px] border border-sidebar-border bg-[hsl(var(--background))] px-2 py-1.5 text-sm outline-none focus:border-primary"
          />
          <button
            type="submit"
            disabled={!name.trim() || create.isPending}
            aria-label="新建协同空间"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] disabled:opacity-40"
          >
            {create.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Plus size={14} />
            )}
          </button>
        </form>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {isLoading ? (
          <div className="flex items-center gap-2 px-2 py-3 text-sm text-[hsl(var(--foreground)/0.6)]">
            <Loader2 size={14} className="animate-spin" />
            加载中
          </div>
        ) : rooms.length === 0 ? (
          <p className="px-2 py-6 text-center text-sm text-[hsl(var(--foreground)/0.6)]">
            还没有协同空间。
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {rooms.map((room) => (
              <li key={room.id}>
                <button
                  type="button"
                  onClick={() => navigate(`/group-chat/${room.id}`)}
                  className={`flex w-full items-center gap-2 rounded-[8px] px-2 py-2 text-left text-sm transition-colors ${
                    room.id === currentRoomId
                      ? "bg-sidebar-item-active font-medium text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                  }`}
                >
                  <Users size={15} className="shrink-0 opacity-70" />
                  <span className="truncate">{room.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="shrink-0 p-2">
        <SidebarUserFooter />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 中央：工作显示区
// ---------------------------------------------------------------------------


/**
 * 协同空间里那块大屏。
 *
 * 显示的是**协同文件**，不是任何智能体会话的窥视口——房间只记录谁说了什么，
 * 智能体的工作现场不往这里同步。所以"展示"这件事的实现就是"把文件放加入协同空间，
 * 再选中它"，和文件空间是同一套东西的两个面。
 */
/**
 * 中央的多标签查看区。
 *
 * **公屏是第一个标签，固定存在、不可关**：它跟着大家走，别人换了内容这里就变。
 * 自己点开的文件各占一个标签，只有自己看得到。两者分开而不是互相覆盖——不然
 * "我想单独翻一眼别的文件"和"我想看大家正在演示什么"会互相打断。
 */
function StagePane({
  roomId,
  stage,
  members,
  tabs,
  activeTab,
  onActivate,
  onCloseTab,
  onShare,
  onStopSharing,
}: {
  roomId: string
  stage: RoomStage | null
  members: ChatRoomMember[]
  /** 自己打开的文件标签，按打开顺序。 */
  tabs: string[]
  activeTab: string
  onActivate: (tab: string) => void
  onCloseTab: (fileName: string) => void
  onShare: (fileName: string) => void
  onStopSharing: () => void
}) {
  const holder = stage
    ? members.find((m) => m.id === stage.holder_member_id)
    : undefined
  const onPublic = activeTab === PUBLIC_TAB
  const shown = onPublic ? (stage?.file_name ?? null) : activeTab

  return (
    <div className="flex h-full min-h-0 flex-col bg-muted/30">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <button
            type="button"
            onClick={() => onActivate(PUBLIC_TAB)}
            className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors ${
              onPublic ? "bg-background font-medium shadow-sm" : "hover:bg-accent"
            }`}
          >
            <MonitorUp size={13} />
            公屏
            {stage && (
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" title="正在演示" />
            )}
          </button>

          {tabs.map((name) => (
            <div
              key={name}
              className={`group flex shrink-0 items-center gap-1 rounded-md pl-2.5 pr-1 py-1 text-xs transition-colors ${
                activeTab === name ? "bg-background font-medium shadow-sm" : "hover:bg-accent"
              }`}
            >
              <button
                type="button"
                onClick={() => onActivate(name)}
                className="max-w-[10rem] truncate"
              >
                {name}
              </button>
              <button
                type="button"
                onClick={() => onCloseTab(name)}
                aria-label={`关闭 ${name}`}
                className="opacity-50 hover:opacity-100"
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>

        {onPublic && stage && (
          <>
            <span className="shrink-0 text-xs text-muted-foreground">
              {holder?.display_name ?? "有人"}在演示
            </span>
            <button
              type="button"
              onClick={onStopSharing}
              className="shrink-0 rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
            >
              结束
            </button>
          </>
        )}
        {!onPublic && (
          <button
            type="button"
            onClick={() => onShare(activeTab)}
            className="shrink-0 rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
          >
            上公屏
          </button>
        )}
        {shown && (
          <a
            // <a download> 是浏览器直接发起的请求，带不上 Authorization 头；
            // 用带 token 的地址，否则 bearer 部署下会下载失败。
            href={getAuthedUrl(roomFileUrl(roomId, shown))}
            download={shown}
            className="shrink-0 px-1 text-xs text-muted-foreground hover:text-foreground"
          >
            下载
          </a>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {!shown ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
            <Monitor size={32} className="opacity-30" />
            <p>公屏上还没有内容。</p>
            <p className="text-xs">
              点文件名在自己的标签里看，点「上屏」放到公屏给大家看。
            </p>
          </div>
        ) : (
          <RoomFilePreview key={shown} roomId={roomId} fileName={shown} />
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 右栏：成员 + 协同文件
// ---------------------------------------------------------------------------

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 点开一个智能体：它这会儿在干什么、在这个空间里做过什么。
 *
 * 只用协同空间自己有的数据（成员状态 + 它的发言与产出）——**不打开它的会话**。
 * 协同空间只记录谁说了什么，它的工具调用和思考过程不往这里同步，这个 dialog
 * 也不该成为绕过那条边界的后门。
 */
function MemberDetailDialog({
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

/**
 * 成员栏里的一行。
 *
 * 群内名（对话里用的那个）在上，原始名和归属在下——改过名之后还得认得出这本来
 * 是谁、算谁的。名字一样时不重复显示。
 */
function MemberRow({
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
    <li className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent">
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
      {canManage && (
        <button
          type="button"
          onClick={() => {
            setDraft(member.display_name)
            setEditing(true)
          }}
          aria-label={`给 ${member.display_name} 改名`}
          title="改在这个空间里的名字"
          className="opacity-0 transition-opacity group-hover:opacity-100"
        >
          <Pencil size={13} className="text-muted-foreground hover:text-foreground" />
        </button>
      )}
      {canRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`移除 ${member.display_name}`}
          className="opacity-0 transition-opacity group-hover:opacity-100"
        >
          <Trash2 size={13} className="text-muted-foreground hover:text-destructive" />
        </button>
      )}
    </li>
  )
}

function MembersAndFilesPanel({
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
                className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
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
                <button
                  type="button"
                  onClick={() => onShare(file.name)}
                  aria-label={`把 ${file.name} 上屏给大家看`}
                  title="上屏给大家看"
                  className="opacity-0 transition-opacity group-hover:opacity-100"
                >
                  <MonitorUp size={13} className="text-muted-foreground hover:text-foreground" />
                </button>
                <button
                  type="button"
                  onClick={() => removeFile.mutate(file.name)}
                  aria-label={`删除 ${file.name}`}
                  className="opacity-0 transition-opacity group-hover:opacity-100"
                >
                  <Trash2 size={13} className="text-muted-foreground hover:text-destructive" />
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

/**
 * 消息正文，把 `@某人` 高亮出来。
 *
 * 只高亮**服务端认下来的那些提及**——正文里随手写的 `@不存在的人` 保持普通样式，
 * 不然看起来像通知到了、其实没有。已退出的成员用灰色：提及记录保留，但那个人
 * 已经不在了。
 */
function MessageText({
  text,
  mentions,
}: {
  text: string
  mentions: ChatRoomMention[]
}) {
  const segments = useMemo(
    () => splitMentionSegments(text, mentions),
    [text, mentions],
  )
  return (
    <>
      {segments.map((segment) =>
        segment.mention ? (
          <span
            key={segment.key}
            className={
              segment.mention.removed
                ? "rounded bg-muted px-0.5 text-muted-foreground"
                : "rounded bg-blue-50 px-0.5 font-medium text-blue-600 dark:bg-blue-950/40 dark:text-blue-400"
            }
            title={segment.mention.removed ? "已退出这个协同空间" : undefined}
          >
            {segment.text}
          </span>
        ) : (
          <span key={segment.key}>{segment.text}</span>
        ),
      )}
    </>
  )
}

function ConversationPane({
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
  const queryClient = useQueryClient()
  const currentUserId = useAuthStore((state) => state.user?.id)
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  const bottomRef = useRef<HTMLDivElement>(null)
  // 补拉游标放 ref：广播 handler 是 effect 里注册一次的闭包，读 state 会读到旧值。
  const seenSeqRef = useRef(0)

  const applyIncoming = useCallback((incoming: ChatRoomMessage[]) => {
    setMessages((prev) => {
      const merged = mergeMessages(prev, incoming)
      seenSeqRef.current = latestSeq(merged)
      return merged
    })
  }, [])

  /**
   * 从自己见过的位置补齐。断线重连、订阅空档、广播丢失都走这一条。
   *
   * ``after`` 是「从旧到新」升序取，所以拿到的总是**最老**的一页。首次打开一个
   * 超过一页的房间时，只取一页会停在最早的 200 条，而当前正在说的话完全看不到——
   * 之后每来一条广播也只会把窗口往前推一格，很难自己追上来。
   *
   * 所以一直翻到服务端给的 ``latest_seq``：没追平时继续取下一页，追平就停。上限
   * 只是防御服务端异常（比如 latest_seq 算错）时不会无限循环。
   */
  const catchUp = useCallback(async () => {
    const PAGE = 200
    // 最多翻 50 页（1 万条）。正常房间一两页就到头，这个上限只在服务端
    // latest_seq 异常时生效。
    for (let i = 0; i < 50; i += 1) {
      const page = await listMessages(roomId, {
        after: seenSeqRef.current,
        limit: PAGE,
      })
      if (page.items.length === 0) break
      applyIncoming(page.items)
      // 追平最新，或者这一页没取满（已经到头）。
      if (latestSeq(page.items) >= page.latest_seq || page.items.length < PAGE) break
    }
  }, [applyIncoming, roomId])

  useEffect(() => {
    const socket = getSocket()
    socket.subscribeChatRoom(roomId)

    const offMessage = socket.onChatRoomMessage((event) => {
      if (event.room_id !== roomId) return
      // 广播那条本身就是完整投影，但仍走一次补拉：它不一定紧接着我们见过的那条，
      // 补拉能把空档一起填上；mergeMessages 按 seq 去重，重复拿到没有副作用。
      void catchUp()
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId, "files"] })
    })
    const offMembers = socket.onChatRoomMembersChanged((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    })
    // 自己被移出空间：服务端已经把我们踢出实时房间了，这里把界面同步过去，
    // 否则会停在一个已经没有权限的页面上继续看着旧消息。
    const offEvicted = socket.onChatRoomEvicted((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
    })
    void catchUp()

    return () => {
      offMessage()
      offMembers()
      offEvicted()
      socket.unsubscribeChatRoom(roomId)
    }
  }, [catchUp, queryClient, roomId])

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

/**
 * 标题栏：改名、调智能体连续发言上限、删除。
 *
 * 上限放在这里是因为它和这个空间怎么用直接相关——纯人讨论几乎碰不到，全靠智能体
 * 轮转的推演一轮就四五条，撞上了要能就地调，而不是去某个设置页翻。
 */
function RoomHeader({
  room,
  onRename,
  onLimitChange,
  onDelete,
}: {
  room: ChatRoomDetail
  onRename: (name: string) => void
  onLimitChange: (limit: number) => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(room.name)
  const [settingsOpen, setSettingsOpen] = useState(false)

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

      <button type="button" onClick={onDelete} aria-label="删除协同空间">
        <Trash2 size={14} className="shrink-0 text-muted-foreground hover:text-destructive" />
      </button>
    </header>
  )
}

// ---------------------------------------------------------------------------
// 页面：四栏布局
// ---------------------------------------------------------------------------

function RoomWorkspace({ roomId }: { roomId: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  // 自己打开的文件标签（公屏不在其中，它固定是第一个）。转移逻辑放在
  // `lib/chat-room-tabs.ts` 里做成纯函数，那里有测试；组件只持有状态。
  const [tabState, setTabState] = useState<TabState>(INITIAL_TABS)
  // 消息由对话面板持有并回传：成员详情要按作者筛"它做过什么"，不必再拉一次。
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  const [openedMemberId, setOpenedMemberId] = useState<string | null>(null)

  const openFile = useCallback((name: string) => {
    setTabState((current) => openTab(current, name))
  }, [])

  const closeFileTab = useCallback((name: string) => {
    setTabState((current) => closeTab(current, name))
  }, [])

  const { data: room, isLoading } = useQuery({
    queryKey: ["chat-room", roomId],
    queryFn: () => getRoom(roomId),
  })

  // 文件列表由右栏也在查，这里共用同一个 query key，不会多打一次请求。
  const { data: files } = useQuery({
    queryKey: ["chat-room", roomId, "files"],
    queryFn: () => listRoomFiles(roomId),
  })
  const fileNames = useMemo(
    () => (files?.items ?? []).map((file) => file.name),
    [files],
  )
  useEffect(() => {
    // 文件被删掉之后，留着一个指向不存在文件的标签，点开是空的，比标签直接
    // 消失更让人困惑。文件列表还没回来时（undefined）什么都不做，别把标签
    // 全清了。
    if (files === undefined) return
    setTabState((current) => dropMissingTabs(current, fileNames))
  }, [fileNames, files])

  // 大屏换手只广播状态，内容各端自己拉——所以收到就重新取一次房间详情。
  useEffect(() => {
    const socket = getSocket()
    return socket.onChatRoomStage((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    })
  }, [queryClient, roomId])

  const share = useMutation({
    mutationFn: (fileName: string) => showOnStage(roomId, fileName),
    onSuccess: () => {
      // 上屏之后切到公屏：既确认了"确实放上去了"，也省得还停在自己的标签里
      // 以为没生效。
      setTabState((current) => ({ ...current, active: PUBLIC_TAB }))
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    },
  })

  const updateSettings = useMutation({
    mutationFn: (patch: { name?: string; agent_turn_limit?: number }) =>
      updateRoom(roomId, patch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
    },
  })

  const removeRoom = useMutation({
    mutationFn: () => deleteRoom(roomId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
      navigate("/group-chat")
    },
  })

  const openedMember =
    room?.members.find((m) => m.id === openedMemberId) ?? null

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        <Loader2 size={16} className="mr-2 animate-spin" />
        加载中
      </div>
    )
  }
  if (!room) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        这个协同不存在，或者你不在里面。
      </div>
    )
  }

  return (
    <PanelGroup direction="horizontal" className="h-full" autoSaveId="group-chat-main-v1">
      <Panel id="gc-conversation" order={1} defaultSize={34} minSize={22}>
        <div className="flex h-full min-h-0 flex-col">
          <RoomHeader
            room={room}
            onRename={(name) => updateSettings.mutate({ name })}
            onLimitChange={(limit) =>
              updateSettings.mutate({ agent_turn_limit: limit })
            }
            onDelete={() => removeRoom.mutate()}
          />
          <div className="min-h-0 flex-1">
            <ConversationPane
              roomId={roomId}
              members={room.members}
              paused={room.agent_paused}
              onOpenFile={openFile}
              onMessages={setMessages}
            />
          </div>
        </div>
      </Panel>

      <ResizeHandle />

      <Panel id="gc-stage" order={2} defaultSize={44} minSize={25}>
        <StagePane
          roomId={roomId}
          stage={room.stage}
          members={room.members}
          tabs={tabState.tabs}
          activeTab={tabState.active}
          onActivate={(tab) => setTabState((current) => ({ ...current, active: tab }))}
          onCloseTab={closeFileTab}
          onShare={(fileName) => share.mutate(fileName)}
          onStopSharing={() => share.mutate("")}
        />
      </Panel>

      <ResizeHandle />

      <Panel
        id="gc-right"
        order={3}
        defaultSize={22}
        minSize={16}
        collapsedSize={0}
        collapsible
      >
        <MembersAndFilesPanel
          roomId={roomId}
          members={room.members}
          createdBy={room.created_by}
          onOpenFile={openFile}
          onShare={(fileName) => share.mutate(fileName)}
          onOpenMember={setOpenedMemberId}
        />
      </Panel>

      {openedMember && (
        <MemberDetailDialog
          member={openedMember}
          messages={messages}
          onOpenFile={openFile}
          onClose={() => setOpenedMemberId(null)}
        />
      )}
    </PanelGroup>
  )
}

export function GroupChatPage({ params }: { params?: { roomId?: string } }) {
  const roomId = params?.roomId
  const leftRef = useRef<ImperativePanelHandle>(null)
  const [leftCollapsed, setLeftCollapsed] = useState(false)

  return (
    // h-screen 而不是 h-full：路由直接挂在这里，没有定高的父级，h-full 会塌成 0。
    // overflow-hidden 让滚动只发生在各个面板内部，页面本身不出现滚动条。
    <div className="flex h-screen min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <div className="flex shrink-0 items-center gap-2 border-b border-sidebar-border bg-sidebar-bg px-2 py-1.5 text-sidebar-foreground">
        <button
          type="button"
          onClick={() =>
            leftCollapsed ? leftRef.current?.expand() : leftRef.current?.collapse()
          }
          aria-label={leftCollapsed ? "展开协同空间列表" : "收起协同空间列表"}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
        >
          <PanelLeft size={16} />
        </button>
        <Users size={15} className="shrink-0 opacity-70" />
        <span className="text-sm font-medium">协同</span>
      </div>

      <div className="min-h-0 flex-1">
        <PanelGroup
          direction="horizontal"
          className="h-full"
          autoSaveId="group-chat-shell-v1"
        >
          <Panel
            ref={leftRef}
            id="gc-rooms"
            order={1}
            defaultSize={16}
            minSize={12}
            collapsedSize={0}
            collapsible
            onCollapse={() => setLeftCollapsed(true)}
            onExpand={() => setLeftCollapsed(false)}
          >
            <RoomListPanel currentRoomId={roomId} />
          </Panel>

          <ResizeHandle disabled={leftCollapsed} />

          <Panel id="gc-body" order={2} minSize={40}>
            {roomId ? (
              // key：换房间时消息、草稿、大屏选中一起归零，不用手写一堆 reset，
              // 也不会漏掉某个 state。
              <RoomWorkspace key={roomId} roomId={roomId} />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Users size={32} className="opacity-30" />
                <p>从左边选一个协同空间，或者新建一个。</p>
              </div>
            )}
          </Panel>
        </PanelGroup>
      </div>
    </div>
  )
}
