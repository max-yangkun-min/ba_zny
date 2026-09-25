import { HoverRowActions } from "@/components/common/HoverRowActions"
import { SessionBranchesButton } from "@/agent/components/session/SessionBranchesButton"
import { IconButton } from "@/components/common/IconButton"
import { isEliteDesignSession } from "@/lib/design-sessions"
import { ChevronRight, MessageSquare, Pencil, Trash2, WandSparkles } from "lucide-react"
import type { FactorySessionTree, SidebarProject, SidebarSession } from "./session-tree"

/** 会话行需要的侧栏状态与动作：由 SidebarImpl 组好一份，递归渲染看板对话时原样往下传。 */
export interface SessionRowContext {
  currentProjectId: number | undefined
  activeSessionId: string | null
  currentUserId?: string
  sessionTreeByProjectId: Map<number, FactorySessionTree>
  expandedSessionIds: Set<string>
  toggleSessionExpanded: (sessionId: string) => void
  editingSessionId: string | null
  sessionTitleDraft: string
  sessionTitleSaving: boolean
  setSessionTitleDraft: (value: string) => void
  cancelRename: () => void
  saveSessionTitle: () => Promise<void>
  beginRenameSession: (projectId: number, session: SidebarSession) => void
  openSessionRow: (projectId: number, session: SidebarSession) => void
  onRemoveSession: (projectId: number, sessionId: string) => void
  getSessionTitle: (session: SidebarSession) => string
}

export function SidebarSessionRow({
  project,
  session,
  depth = 0,
  ctx,
}: {
  project: SidebarProject
  session: SidebarSession
  depth?: number
  ctx: SessionRowContext
}) {
  // 本人会话：无拥有者信息（老会话）或拥有者就是当前用户
  const isOwn = !session.owner_user_id || session.owner_user_id === ctx.currentUserId
  const active = project.id === ctx.currentProjectId && session.session_id === ctx.activeSessionId
  const boardSessions =
    ctx.sessionTreeByProjectId.get(project.id)?.childrenByParent.get(session.session_id) ?? []
  const boardSessionsExpanded = ctx.expandedSessionIds.has(session.session_id)
  return (
    <div className="flex flex-col gap-px">
      {/* 底色挂在整行上，不是挂在文字那层。原来选中态是文字外面一个小圆角块，
          和悬停时整行变色对不上；Manus 两种状态都是整行。 */}
      <div
        className={`hover-row group/session flex items-center rounded-[10px] ${
          active
            ? "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]"
            : "hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]"
        }`}
        // depth 0（项目自己的根会话）也要缩进一级——之前是 depth>0 才缩进，
        // 根会话跟项目行完全对齐，看不出"这是项目底下的对话"这层嵌套关系。
        style={{ marginLeft: (depth + 1) * 14 }}
      >
        {boardSessions.length > 0 ? (
          <button
            type="button"
            onClick={() => ctx.toggleSessionExpanded(session.session_id)}
            className="grid h-9 w-6 shrink-0 place-items-center text-muted-foreground hover:text-foreground"
            title={
              boardSessionsExpanded
                ? "收起看板对话"
                : `展开看板对话（${boardSessions.length}）`
            }
            aria-label={
              boardSessionsExpanded
                ? "收起看板对话"
                : `展开看板对话（${boardSessions.length}）`
            }
            aria-expanded={boardSessionsExpanded}
          >
            <ChevronRight
              size={12}
              className={
                boardSessionsExpanded ? "rotate-90 transition-transform" : "transition-transform"
              }
            />
          </button>
        ) : (
          // 没有看板对话的行也留出同宽的位置，否则同一层的会话名会错开。
          <span className="h-9 w-6 shrink-0" aria-hidden="true" />
        )}
        {ctx.editingSessionId === session.session_id ? (
          <input
            // biome-ignore lint/a11y/noAutofocus: inline rename should be immediately editable
            autoFocus
            value={ctx.sessionTitleDraft}
            disabled={ctx.sessionTitleSaving}
            onChange={(event) => ctx.setSessionTitleDraft(event.target.value)}
            onBlur={ctx.cancelRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                void ctx.saveSessionTitle()
              }
              if (event.key === "Escape") {
                event.preventDefault()
                ctx.cancelRename()
              }
            }}
            className="mx-1 h-8 min-w-0 flex-1 rounded-[8px] border border-sidebar-border bg-background px-2 text-xs outline-none focus:border-ring"
          />
        ) : (
          <button
            type="button"
            onClick={() => ctx.openSessionRow(project.id, session)}
            className="flex h-9 min-w-0 flex-1 items-center gap-2 pr-2 text-left"
          >
            {isEliteDesignSession(session) ? (
              <WandSparkles size={16} className="shrink-0 text-muted-foreground" />
            ) : (
              <MessageSquare size={16} className="shrink-0 text-muted-foreground" />
            )}
            <span
              className={`min-w-0 flex-1 truncate text-xs ${
                active ? "text-foreground" : "text-secondary-foreground"
              }`}
            >
              {ctx.getSessionTitle(session)}
            </span>
            {boardSessions.length > 0 && !boardSessionsExpanded ? (
              <span
                className="shrink-0 rounded-full border border-border bg-muted px-1 py-0.5 text-[8px] font-medium text-muted-foreground"
                title={`这次对话发起了 ${boardSessions.length} 个看板对话`}
              >
                看板 {boardSessions.length}
              </span>
            ) : null}
            {session.board_task_id != null ? (
              <span
                className="shrink-0 rounded-full border border-border bg-muted px-1 py-0.5 text-[8px] font-medium text-foreground"
                title={`看板任务 #${session.board_task_id}`}
              >
                #{session.board_task_id}
              </span>
            ) : null}
            {session.owner_user_id && session.owner_user_id !== ctx.currentUserId
              ? (() => {
                  const ownerName =
                    session.owner_display_name?.trim() || session.owner_username || "他人"
                  return (
                    <span
                      className="shrink-0 rounded-full bg-muted px-1 py-0.5 text-[8px] text-muted-foreground"
                      title={`会话拥有者：${ownerName}`}
                    >
                      {Array.from(ownerName).length > 3
                        ? `${Array.from(ownerName).slice(0, 3).join("")}…`
                        : ownerName}
                    </span>
                  )
                })()
              : null}
          </button>
        )}
        <HoverRowActions className="pr-1">
          {isOwn ? <SessionBranchesButton session={session} sessionId={session.session_id} onCheckout={() => ctx.openSessionRow(project.id, session)} /> : null}
          <IconButton
            icon={Pencil}
            label="修改对话名称"
            size="sm"
            onClick={() => ctx.beginRenameSession(project.id, session)}
          />
          {/* 专业设计任务不给删除入口：这个按钮删的是会话本身，而看板卡片还
              指着它、还记着一次成功交付——删掉之后工作台打不开、
              `blade elite-design export` 找不到工作区、设计过程也没了，全是
              不可逆的。要清理请从看板上处理整张卡片。 */}
          {isEliteDesignSession(session) ? null : (
            <IconButton
              icon={Trash2}
              label="从项目中移除"
              size="sm"
              tone="danger"
              onClick={() => ctx.onRemoveSession(project.id, session.session_id)}
            />
          )}
        </HoverRowActions>
      </div>
      {boardSessionsExpanded
        ? boardSessions.map((child) => (
            <SidebarSessionRow
              key={child.session_id}
              project={project}
              session={child}
              depth={depth + 1}
              ctx={ctx}
            />
          ))
        : null}
    </div>
  )
}
