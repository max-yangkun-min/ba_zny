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

// 侧栏的实现拆在 ./sidebar/ 下；这里是对外入口（悬浮展开层 + 两份实例共享的浏览状态），
// 纯函数与小组件原样转出，调用方和测试仍从这个路径导入。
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

  // "浏览结构"状态由这层统一持有、传给下面两份 Impl 实例共用（见
  // FactoryWorkspaceSidebarBrowseState 的注释）——rail 收起态和悬浮展开的
  // 覆盖层看到的必须是同一份筛选/展开进度，不能各自独立、悬浮一下就重置。
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [mainListExpandOverride, setMainListExpandOverride] = useState<Map<number, boolean>>(
    () => new Map(),
  )
  const [expandedSessionIds, setExpandedSessionIds] = useState<Set<string>>(() => new Set())
  const [showAllSessionProjectIds, setShowAllSessionProjectIds] = useState<Set<number>>(
    () => new Set(),
  )
  const [draftsExpanded, setDraftsExpanded] = useState(true)
  const browseState: FactoryWorkspaceSidebarBrowseState = {
    pinnedOnly,
    setPinnedOnly,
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

  // rail 和悬浮覆盖层这里是相邻的兄弟节点（跟 UnifiedShell 那份不一样，那边
  // 覆盖层排在整个 PanelGroup 之后、跟 rail 不相邻），所以只用一个包住两者的
  // ref 就够统一判断"焦点是不是真的离开了 rail+覆盖层这整块区域"——不在 rail、
  // 覆盖层各自身上分别挂 onFocus/onBlur，那样任何一边单独失焦都会误关，即使
  // 焦点只是移到了另一边。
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
  // 树上不同位置的不同组件，收起/展开一次就把 pinnedOnly、展开的项目/对话、
  // draftsExpanded 这些本地状态整个卸载重建掉。改成外层 div 和真实实例永远
  // 渲染，只有悬浮覆盖层（第二份实例）跟着 canPeek 有无。
  return (
    <div
      ref={wrapperRef}
      className="relative h-full shrink-0"
      onMouseEnter={canPeek ? openPeek : undefined}
      // 收起判断放在这个外层容器上，不放在悬浮层自己身上：真实把手为了盖过
      // 悬浮层能被点到（见 SidebarResizeHandle 里 z-50 的说明）层级比悬浮层
      // 高，鼠标划过去时悬浮层会被判定成"被挡住了"进而在它自己身上触发
      // mouseleave——但鼠标其实还在这整块区域里，没有真的离开。mouseenter/
      // mouseleave 只看有没有跨出这层外层容器自己的边界，不看中间哪个子元素
      // 盖住了哪个，能天然避开这个问题。
      onMouseLeave={canPeek ? scheduleClose : undefined}
      // 不接 onFocus：这里 rail 和悬浮层虽然 DOM 相邻，键盘 Tab 能顺着流入
      // 悬浮层，但那只解决了"最后一步够不到"——聚焦 rail 上任意一个按钮就
      // 立刻展开悬浮层的话，展开态的 z-40 层会先盖住 rail 剩下还没 Tab 到的
      // 那些按钮的焦点环，用户得先摸黑 Tab 完 rail 剩余控件、才会看到焦点
      // 落在悬浮层的可见控件上，比不展开更让人困惑。rail 上每个按钮本身不
      // 依赖悬浮展开也能直接 Tab+Enter 操作，跟聊天侧栏那份是同一个道理。
      onBlur={canPeek ? handleWrapperBlur : undefined}
    >
      <FactoryWorkspaceSidebarImpl {...props} {...browseState} peekOverlayVisible={isHoverPeeking} />
      {canPeek && (
        <div
          ref={setOverlayNode}
          className={cn(
            "absolute inset-y-0 left-0 z-40 shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          // 收起态才把悬浮覆盖层挂进无障碍树——展开或者还没悬浮时它是屏幕外的
          // 第二份侧栏，pointer-events-none 只挡鼠标，屏幕阅读器的虚拟导航还是
          // 会遍历到它；inert 才能同时把它从可达性树和 Tab 顺序里摘掉。
          inert={!isHoverPeeking}
        >
          <PortalContainerProvider value={overlayNode}>
            <FactoryWorkspaceSidebarImpl
              {...props}
              {...browseState}
              collapsed={false}
              isHoverPeekOverlay
            />
          </PortalContainerProvider>
        </div>
      )}
    </div>
  )
}
