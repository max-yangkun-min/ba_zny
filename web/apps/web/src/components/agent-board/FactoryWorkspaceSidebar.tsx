import { useFactoryProjectActions } from "@/components/studio/app-dev/use-factory-project-actions"
import { toFactoryProject } from "@/lib/factory-projects"
import type { ProjectAction } from "@/components/studio/app-dev/ProjectActionsMenu"
import type { SidebarProject } from "./sidebar/session-tree"
import { cn } from "@/lib/utils"
import { PortalContainerProvider } from "@blade-hq/ui/lib/overlay-container"
import { useMediaQuery } from "@/hooks/use-media-query"
import type { FocusEvent } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type FactoryWorkspaceSidebarBrowseState,
  FactoryWorkspaceSidebarImpl,
  type FactoryWorkspaceSidebarProps,
} from "./sidebar/SidebarImpl"

export { InvitedProjectBadge } from "./sidebar/InvitedProjectBadge"
export { FactorySidebarProjectsLoading } from "./sidebar/sidebar-loading"
export {
  buildFactorySessionTree,
  canDeleteFactoryProject,
  type FactorySessionTree,
  factoryProjectOwnerLabel,
  factorySessionAncestors,
  isFactoryProjectQuery,
  isInvitedFactoryProject,
  type SidebarSession,
  shouldShowFactoryDrafts,
} from "./sidebar/session-tree"

/** 折叠态下鼠标悬浮/键盘聚焦到细长条时，用覆盖层展开完整侧栏内容，跟
 * UnifiedShell（聊天侧栏）rail 悬浮展开是同一套交互，这里独立实现一份是
 * 因为软件工厂侧栏是自己的宽度拖拽/折叠状态机，不接入 react-resizable-panels。
 * 悬浮层是收窄的 <aside> 之外新包一层 relative 容器里的 absolute 兄弟节点，
 * 不影响真实宽度，移开自动收起，不碰 collapsed 这个受控状态本身。 */
export function FactoryWorkspaceSidebar(props: FactoryWorkspaceSidebarProps) {
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [isHoverPeeking, setIsHoverPeeking] = useState(false)
  const closeTimeoutRef = useRef<number | null>(null)

  const [pinnedExpanded, setPinnedExpanded] = useState(true)
  const [projectsExpanded, setProjectsExpanded] = useState(true)
  const projectActions = useFactoryProjectActions(props.currentProject?.id)
  const onProjectAction = (action: ProjectAction, project: SidebarProject) => {
    const factoryProject = toFactoryProject(project)
    if (factoryProject) projectActions.run(action, factoryProject)
  }
  const [mainListExpandOverride, setMainListExpandOverride] = useState<Map<number, boolean>>(
    () => new Map(),
  )
  const [expandedSessionIds, setExpandedSessionIds] = useState<Set<string>>(() => new Set())
  const [showAllSessionProjectIds, setShowAllSessionProjectIds] = useState<Set<number>>(
    () => new Set(),
  )
  const [draftsExpanded, setDraftsExpanded] = useState(true)
  const browseState: FactoryWorkspaceSidebarBrowseState = {
    pinnedExpanded,
    projectsExpanded,
    onTogglePinned: () => setPinnedExpanded((expanded) => !expanded),
    onToggleProjects: () => setProjectsExpanded((expanded) => !expanded),
    mainListExpandOverride,
    setMainListExpandOverride,
    expandedSessionIds,
    setExpandedSessionIds,
    showAllSessionProjectIds,
    setShowAllSessionProjectIds,
    draftsExpanded,
    setDraftsExpanded,
  }

  const cancelClose = useCallback(() => {
    if (closeTimeoutRef.current !== null) {
      window.clearTimeout(closeTimeoutRef.current)
      closeTimeoutRef.current = null
    }
  }, [])

  const openPeek = useCallback(() => {
    cancelClose()
    setIsHoverPeeking(true)
  }, [cancelClose])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimeoutRef.current = window.setTimeout(() => setIsHoverPeeking(false), 150)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  useEffect(() => {
    if (!props.collapsed || isMobile) {
      cancelClose()
      setIsHoverPeeking(false)
    }
  }, [props.collapsed, isMobile, cancelClose])

  const canPeek = props.collapsed && !isMobile
  const wrapperRef = useRef<HTMLDivElement>(null)
  // 悬浮层里打开的 Popover/DropdownMenu（账号菜单、项目"..."操作菜单、
  // 历史项目里每个项目/会话的操作菜单……）默认 Portal 到 document.body，
  // 跟悬浮层自己的 DOM 子树完全脱钩——鼠标/焦点移进去，在浏览器眼里就是
  // "离开了"悬浮层，会把它自动收起，弹层内容却不会跟着收，只能晾在原地。
  // 用这份 state 把悬浮层的 DOM 节点喂给 PortalContainerProvider，让悬浮层
  // 内部触发的弹层落进悬浮层自己的子树里，下面的 contains() 判断天然覆盖
  // 住它们——用 state 是因为 Context 的值要在这个节点真正挂载后才更新
  // 重渲染，纯 ref 不会触发依赖它的组件重渲染。
  const [overlayNode, setOverlayNode] = useState<HTMLDivElement | null>(null)

  const handleWrapperBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const related = event.relatedTarget
      if (related === null) return
      if (related instanceof Node && wrapperRef.current?.contains(related)) return
      scheduleClose()
    },
    [scheduleClose],
  )

  // 真正的实例（第一个 FactoryWorkspaceSidebarImpl）不能跟着 canPeek 在
  // "直接返回它自己" 和 "包一层 div 再返回" 之间切换——那样 React 会把它当成
  // 树上不同位置的不同组件，收起/展开一次就把分区、项目/对话的展开状态、
  // draftsExpanded 这些本地状态整个卸载重建掉。改成外层 div 和真实实例永远
  // 渲染，只有悬浮覆盖层（第二份实例）跟着 canPeek 有无。
  return (
    <div
      ref={wrapperRef}
      className="relative h-full shrink-0"
      onMouseEnter={canPeek ? openPeek : undefined}
      onMouseLeave={canPeek ? scheduleClose : undefined}
      onBlur={canPeek ? handleWrapperBlur : undefined}
    >
      <FactoryWorkspaceSidebarImpl {...props} {...browseState} onProjectAction={onProjectAction} peekOverlayVisible={isHoverPeeking} />
      {canPeek && (
        <div
          ref={setOverlayNode}
          className={cn(
            "absolute inset-y-0 left-0 z-40 shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          inert={!isHoverPeeking}
        >
          <PortalContainerProvider value={overlayNode}>
            <FactoryWorkspaceSidebarImpl
              {...props}
              {...browseState}
              onProjectAction={onProjectAction}
              collapsed={false}
              isHoverPeekOverlay
            />
          </PortalContainerProvider>
        </div>
      )}
      {projectActions.dialogs}
    </div>
  )
}
