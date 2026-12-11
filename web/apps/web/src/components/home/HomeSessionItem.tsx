import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { TopicAddButton } from "../chat-groups/TopicAddToChat"
import { HoverRowActions } from "@/components/common/HoverRowActions"
import { cn } from "@/lib/utils"
import type { SessionInfo } from "@/agent"
import {
  Ellipsis,
  FolderInput,
  GitBranch,
  Loader2,
  MessageCircleMore,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react"
import { lazy, Suspense, useState, type MouseEvent as ReactMouseEvent } from "react"
import { toast } from "sonner"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import {
  formatRelativeTime,
  getSessionLabel,
  getSessionTimestamp,
  getStatusMeta,
  isDefaultSessionWorkspace,
  isSkillEditorSession,
} from "../session/session-utils"
import { getSessionTitleWithoutInternalId, type PersonalAgentRole } from "../session/session-list-utils"
import { StatusBadge } from "../common/StatusBadge"
import { HighlightedText } from "./HighlightedText"
import { SESSION_DRAG_TYPE } from "../layout/sidebar-group-drag"
import "../layout/recent-session-batch.css"

export interface SessionBatchSelect {
  checked: boolean
  failed: boolean
  busy: boolean
  onToggle: (checked: boolean) => void
}

const SessionBranchesDialog = lazy(() => import("@/agent/components/session/SessionBranchesDialog"))

const SIDEBAR_HISTORY_ITEM_TEXT_CLASS = "text-[14px]"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-[12px]"

/**
 * 个人助手会话在原来「SDK」标签的位置显示角色。用业务语言而不是
 * main / worker / display：看到这个标签的是非技术用户。
 */
const PERSONAL_AGENT_ROLE_LABELS = {
  main: "主会话",
  worker: "派遣任务",
  display: "整理",
} as const

function focusInputOnMount(element: HTMLInputElement | null) {
  element?.focus()
}

export interface HomeSessionItemProps {
  session: SessionInfo
  isActive: boolean
  isEditing: boolean
  titleDraft: string
  titleSaving: boolean
  /** 个人助手角色，用于区分主助手和分工会话的图标。 */
  personalAgentRole?: PersonalAgentRole | null
  compact?: boolean
  showInitiator?: boolean
  topicLabel?: string
  highlightQuery?: string
  onNavigate: () => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (text: string) => void
  onSaveTitle: () => Promise<void> | void
  onTogglePin: () => Promise<void> | void
  onConfirmDelete: (deleteWorkspace: boolean) => Promise<void>
  moveOptions?: { id: string; name: string }[]
  currentGroupId?: string | null
  onReference?: () => void
  onMove?: (projectId: string | null) => Promise<void>
  /** 最近对话批量删除。不传时这一行没有复选框。 */
  batch?: SessionBatchSelect
}

export function HomeSessionItem({
  session,
  isActive,
  isEditing,
  titleDraft,
  titleSaving,
  personalAgentRole = null,
  highlightQuery = "",
  showInitiator = false,
  topicLabel,
  compact = false,
  onNavigate,
  onBeginEdit,
  onCancelEdit,
  onDraftChange,
  onSaveTitle,
  onTogglePin,
  onConfirmDelete,
  moveOptions = [], currentGroupId = null, onMove, onReference, batch,
}: HomeSessionItemProps) {
  const groupsEnabled = useChatGroupsEnabled()
  const [menuOpen, setMenuOpen] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteWorkspace, setDeleteWorkspace] = useState(false)
  const [moving, setMoving] = useState(false)

  // 只看 intent 是否带 personal-agent 前缀：PA 会话的 initiator 可能是 ui 或 sdk，
  // 不能靠它判断，否则历史会话会继续把内部 ID 显给用户。
  const label = getSessionTitleWithoutInternalId(session, getSessionLabel(session))
  const roleLabel = personalAgentRole ? PERSONAL_AGENT_ROLE_LABELS[personalAgentRole] : null
  const statusMeta = getStatusMeta(session.status)
  const relativeTime = formatRelativeTime(getSessionTimestamp(session))
  const isPinned = Boolean(session.is_pinned)
  const isRunning = session.status === "running"
  const isWaitingForInput = session.status === "waiting_for_input"
  const hoverTitle = isWaitingForInput ? "等待输入" : isRunning ? "工作中" : null
  const availableMoveOptions = moveOptions.filter((item) => item.id !== currentGroupId)
  const canBranch = session.viewer_role !== "viewer" && !isSkillEditorSession(session)

  async function handleTogglePin() {
    if (pinning) return
    setPinning(true)
    try {
      await onTogglePin()
    } catch (error) {
      const message = error instanceof Error ? error.message : "操作失败"
      toast.error(`${isPinned ? "取消置顶" : "置顶"}失败：${message}`)
    } finally {
      setPinning(false)
    }
  }

  async function handleMoveSession(targetGroupId: string | null) {
    if (!onMove || moving) return
    setMoving(true)
    try {
      await onMove(targetGroupId)
      setMenuOpen(false)
    } catch (error) {
      toast.error(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`)
    } finally {
      setMoving(false)
    }
  }

  async function handleConfirmDelete(event: ReactMouseEvent) {
    event.stopPropagation()
    if (deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await onConfirmDelete(deleteWorkspace)
      setDeleteOpen(false)
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      setDeleteError(`删除失败：${message}`)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <div
        draggable={groupsEnabled && !isEditing}
        onDragStart={(event) => {
          if (!groupsEnabled || isEditing) return
          if ((event.target as HTMLElement).closest("button, input, a")) {
            event.preventDefault()
            return
          }
          event.dataTransfer.effectAllowed = "move"
          event.dataTransfer.setData(SESSION_DRAG_TYPE, session.id)
          event.dataTransfer.setData("text/plain", session.id)
        }}
        role={isEditing ? undefined : "button"}
        tabIndex={isEditing ? undefined : 0}
        onClick={isEditing ? undefined : (event) => {
          const target = event.target as HTMLElement
          if (!event.currentTarget.contains(target)) return
          const interactive = target.closest("button, a, input, label")
          if (!interactive || interactive === event.currentTarget) {
            onNavigate()
          }
        }}
        onKeyDown={
          isEditing
            ? undefined
            : (event) => {
                if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) {
                  event.preventDefault()
                  onNavigate()
                }
              }
        }
        className={cn(
          compact ? "py-1.5" : "py-2",
          "group hover-row flex w-full flex-col rounded-[9px] px-[9px] text-left transition-colors",
          !isEditing &&
            "cursor-pointer text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          isActive && "bg-sidebar-item-active text-foreground [--hover-row-surface:hsl(var(--sidebar-item-active))]",
        )}
        title={
          isEditing
            ? undefined
            : (hoverTitle ?? `${label} · ${statusMeta.label} · ${relativeTime}`)
        }
      >
        {isEditing ? (
          <div className="flex min-w-0 flex-col gap-2 pl-5">
            <input
              ref={focusInputOnMount}
              type="text"
              aria-label="编辑对话名称"
              value={titleDraft}
              disabled={titleSaving}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void onSaveTitle()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  onCancelEdit()
                }
              }}
              className="min-w-0 rounded-md border border-border bg-card px-2 py-1.5 text-foreground outline-none transition-colors focus:border-ring disabled:opacity-60"
              placeholder="对话名称"
            />
          </div>
        ) : (
          <div className="relative flex min-w-0 items-center gap-1.5">
            {batch ? (
              <label
                data-recent-batch="check"
                data-failed={batch.failed ? "1" : undefined}
                onClick={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <input
                  type="checkbox"
                  aria-label="选择这条对话"
                  checked={batch.checked}
                  disabled={batch.busy}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => batch.onToggle(event.target.checked)}
                />
              </label>
            ) : null}
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left">
              {isWaitingForInput ? (
                <MessageCircleMore
                  size={15}
                  strokeWidth={1.7}
                  className="shrink-0 animate-pulse text-[hsl(var(--swf-warning))]"
                  aria-hidden="true"
                />
              ) : isRunning ? (
                <Loader2
                  size={16}
                  className="shrink-0 animate-spin text-[hsl(var(--swf-success))]"
                  aria-hidden="true"
                />
              ) : (
                <MessagesSquare
                  size={16}
                  className="shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              )}
              {isPinned && isActive ? (
                <Pin
                  size={12}
                  className="shrink-0 fill-primary text-primary"
                  aria-label="已置顶"
                />
              ) : null}
              <span
                title={label}
                className={cn(
                  "min-w-0 flex-1 truncate leading-snug [mask-image:linear-gradient(90deg,#000_0%,#000_calc(100%-14px),transparent_100%)]",
                  compact ? "text-[13px] font-normal" : `${SIDEBAR_HISTORY_ITEM_TEXT_CLASS} font-medium`,
                )}
              >
                <HighlightedText text={label} query={highlightQuery} />
              </span>
              {showInitiator && (roleLabel || session.initiator === "sdk") ? (
                <span className="shrink-0 rounded bg-sidebar-item-active px-1 text-[10px] text-muted-foreground">
                  {roleLabel ?? "SDK"}
                </span>
              ) : null}
              {!session.is_persistent ? (
                <span
                  className="inline-flex shrink-0 items-center rounded-full border border-muted-foreground/25 px-1.5 py-0.5 text-[9px] font-medium text-muted-foreground"
                  title="临时会话\n每次干净环境，结束自动清理"
                  aria-label="临时会话"
                >
                  临时
                </span>
              ) : null}
              {session.runtime_kind === "lite" ? (
                <span className="shrink-0">
                  <StatusBadge status="lite" />
                </span>
              ) : null}
              {session.is_example ? (
                <span className="shrink-0">
                  <StatusBadge status="example" />
                </span>
              ) : null}
            </div>
            {batch?.failed ? <span data-recent-batch="row-error">失败</span> : null}
            {relativeTime ? (
              <span
                className={cn(
                  "shrink-0 text-[11px] tabular-nums text-muted-foreground/70 transition-opacity duration-150 group-hover:opacity-0 [@media(hover:none)]:opacity-0",
                  (menuOpen || pinning) && "opacity-0",
                )}
                aria-hidden="true"
              >
                {relativeTime}
              </span>
            ) : null}
            <HoverRowActions inlineOnTouch className="gap-0.5 rounded-md" visible={menuOpen || pinning}>
              {onReference ? <TopicAddButton onAdd={onReference} /> : null}
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    onClick={(event) => event.stopPropagation()}
                    disabled={pinning}
                    className="grid h-6 w-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-item-active hover:text-foreground disabled:opacity-60"
                    aria-label="更多操作"
                    title="更多操作"
                  >
                    {pinning ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Ellipsis size={15} aria-hidden="true" />
                    )}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={6}
                  className="w-44"
                  onClick={(event) => event.stopPropagation()}
                >
                  <DropdownMenuItem
                    disabled={pinning}
                    onSelect={() => {
                      void handleTogglePin()
                    }}
                  >
                    {isPinned ? (
                      <PinOff size={14} aria-hidden="true" />
                    ) : (
                      <Pin size={14} aria-hidden="true" />
                    )}
                    <span>{isPinned ? "取消置顶" : "置顶对话"}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      onBeginEdit()
                    }}
                  >
                    <Pencil size={14} aria-hidden="true" />
                    <span>修改名称</span>
                  </DropdownMenuItem>
                  {groupsEnabled && onMove ? (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger disabled={moving}>
                        <FolderInput size={14} aria-hidden="true" />
                        <span>移动到工作空间</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="w-48">
                        {currentGroupId ? (
                          <DropdownMenuItem
                            disabled={moving}
                            onSelect={() => {
                              void handleMoveSession(null)
                            }}
                          >
                            移出工作空间
                          </DropdownMenuItem>
                        ) : null}
                        {availableMoveOptions.map((item) => (
                          <DropdownMenuItem
                            key={item.id}
                            disabled={moving}
                            onSelect={() => {
                              void handleMoveSession(item.id)
                            }}
                          >
                            <span className="truncate">{item.name}</span>
                          </DropdownMenuItem>
                        ))}
                        {!currentGroupId && availableMoveOptions.length === 0 ? (
                          <DropdownMenuItem disabled>暂无其他工作空间</DropdownMenuItem>
                        ) : null}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : null}
                  {groupsEnabled && canBranch ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        setBranchesOpen(true)
                      }}
                    >
                      <GitBranch size={14} aria-hidden="true" />
                      <span>对话分支</span>
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      setDeleteError(null)
                      setDeleteOpen(true)
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>删除对话</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </HoverRowActions>
          </div>
        )}
        {!isEditing && topicLabel ? <p className="mt-0.5 truncate pl-6 text-[11px] text-muted-foreground">{topicLabel}</p> : null}
        {!isEditing && session.match?.snippet ? (
          <div
            className={cn(
              "mt-1 line-clamp-2 break-words pl-5 leading-snug text-muted-foreground",
              SIDEBAR_SECONDARY_TEXT_CLASS,
            )}
          >
            <HighlightedText
              text={session.match.snippet.text}
              query={highlightQuery}
              highlightClassName="rounded-sm bg-[hsl(var(--swf-warning-soft))] px-0.5 font-medium text-foreground"
            />
          </div>
        ) : null}
      </div>

      {groupsEnabled && branchesOpen ? (
        <Suspense fallback={null}>
          <SessionBranchesDialog
            sessionId={session.id}
            onClose={() => setBranchesOpen(false)}
            onCheckout={() => {
              setBranchesOpen(false)
              onNavigate()
            }}
          />
        </Suspense>
      ) : null}

      <Dialog
        open={deleteOpen}
        onOpenChange={(next) => {
          if (!next) {
            setDeleteError(null)
          }
          setDeleteOpen(next)
        }}
      >
        <DialogContent
          className="sm:max-w-[400px]"
          onClick={(event) => event.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle className="text-base">确定要删除这个对话吗？</DialogTitle>
            <DialogDescription className="text-xs">
              删除后这个对话和它的所有内容都会消失，无法恢复。
            </DialogDescription>
          </DialogHeader>
          {isDefaultSessionWorkspace(session) ? (
            <label className="flex items-start gap-2 rounded-md bg-muted p-2.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={deleteWorkspace}
                onChange={(event) => setDeleteWorkspace(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                {session.chat_group_id
                  ? "同时删除工作文件；如果使用此工作空间的私人工作目录，你的其他会话也会失去这些文件"
                  : "同时删除这个会话在“智能助手工作空间”中的文件"}
              </span>
            </label>
          ) : null}
          {deleteError ? <p className="text-xs text-destructive">{deleteError}</p> : null}
          <DialogFooter>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                setDeleteOpen(false)
              }}
              disabled={deleting}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              onClick={(event) => void handleConfirmDelete(event)}
              disabled={deleting}
              className="flex items-center justify-center gap-1 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:opacity-90 disabled:opacity-50"
            >
              {deleting ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null}
              删除
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
