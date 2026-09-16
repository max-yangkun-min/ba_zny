import { ChevronRight } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Link, useLocation } from "wouter"
import { cn } from "@/lib/utils"
import type { NavStoreGroup, ResolvedNavTab } from "@/lib/nav-tabs"
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover"

/**
 * 侧栏里的「商店」分组行：弹出二级菜单，里面是收进这个分组的几个页签。展开态
 * 鼠标移上去就展开；rail 的悬停被「悬浮展开整条侧栏」占着，只在点击/键盘时打开
 * （见 opensOnHover）。两种形态共用这一份二级菜单，只有触发行的排版不一样，由
 * 调用方把排版样式传进来；选中态和颜色两边一致，都从这里出。
 *
 * 为什么是 Popover 而不是 NavigationMenu：内容必须**渲染到 body**。侧栏在
 * `react-resizable-panels` 的 Panel 里，那个 Panel 带 `overflow: hidden`，内联
 * 渲染的浮层会被裁在侧栏右缘之内、三个链接一个都点不到（实测 elementFromPoint
 * 拿到的是面板外的 div）。Popover 走 Popper + Portal，天然逃出裁切，也天然落进
 * `PortalContainerProvider` 给悬浮展开层的那个子树里。Menu 部件（DropdownMenu）
 * 同样有 popper，但它把这里当成命令菜单：打开即接管焦点、指针划过条目即聚焦，
 * 想不打扰用户就得四处拦截，所以也不用。
 *
 * 剩下手写的只有悬停这一层（Popover 没有"悬停开合"的语义）：开合 + 140ms 移入
 * 宽限，以及悬停开合时不碰焦点。
 */
const CLOSE_DELAY_MS = 140

interface StoreNavGroupProps {
  group: NavStoreGroup
  /** rail 只有图标，expanded 是完整的导航行；两者的排版差异由调用方给。 */
  variant: "rail" | "expanded"
  /** 触发行的排版样式（尺寸、间距、排版），不含颜色——颜色跟同一份二级菜单里
   *  的条目共用，避免高亮态在两条路径上各写一遍。 */
  triggerClassName: string
}

export function StoreNavGroup({ group, variant, triggerClassName }: StoreNavGroupProps) {
  const [location] = useLocation()
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<number | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  // 这次打开是谁发起的，两件事都看它：
  // · 焦点——Popover 默认"打开时聚焦内容、关闭时把焦点还给触发元素"，那套对键盘和
  //   点击是对的，对悬停不是：鼠标从侧栏上划过去不该把焦点从聊天输入框抢走。菜单
  //   已经开着时指针扫过触发行不算重新打开，所以只在"从关到开"的那一次记（否则键盘
  //   打开着的时候指针掠过就能把键盘意图改掉，随后按 Escape 焦点就没处可还）；
  // · 点击——悬停已经把菜单打开了，紧接着的那次点击不能再当"切换"（会一开就关，
  //   而指针还停在触发器上、不会再触发 mouseenter，看起来像点了没反应）；它只把这次
  //   打开交接给点击，再点一次才关。触屏合成的 mouseenter + click 走的是同一条路。
  const openSourceRef = useRef<"hover" | "activation" | null>(null)

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  const cancelScheduledClose = () => {
    if (closeTimerRef.current === null) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }

  const scheduleClose = () => {
    cancelScheduledClose()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpen(false)
    }, CLOSE_DELAY_MS)
  }

  // rail 的悬停已经被"悬浮展开整条侧栏"占用了：UnifiedShell 在 rail 容器上挂
  // onMouseEnter 展开覆盖层，而覆盖层里就是一份展开态侧栏，带着自己的「商店」行。
  // 这里再悬停开一个二级菜单，就会和覆盖层里那份同时出现两个菜单。所以 rail 只在
  // 点击/键盘时打开：鼠标用户走覆盖层里那份，键盘用户（不触发悬浮展开）仍然拿得到。
  const opensOnHover = variant === "expanded"

  const openByHover = () => {
    if (!open) openSourceRef.current = "hover"
    cancelScheduledClose()
    setOpen(true)
  }

  const openByActivation = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 键盘（Enter/Space）触发的 click 没有指针的 detail：那种打开要把焦点送进
    // 菜单，用户才能接着 Tab 到里面的页签，所以按"键盘发起"处理。
    const keyboardInitiated = event.detail === 0
    cancelScheduledClose()
    if (keyboardInitiated) {
      openSourceRef.current = "activation"
      setOpen(true)
      return
    }
    if (open && openSourceRef.current === "hover") {
      // 悬停已经打开了：这次点击保持打开（见 openSourceRef 的注释）。
      openSourceRef.current = "activation"
      return
    }
    openSourceRef.current = open ? null : "activation"
    setOpen((previous) => !previous)
  }

  /** 关掉菜单，并把焦点还给分组行——键盘用户关掉后不该丢掉侧栏里的位置。
   *  悬停开的那次不算：那一路全程不动焦点（见 onOpenAutoFocus/onCloseAutoFocus）。 */
  const closeAndRestoreFocus = () => {
    const hoverOpened = openSourceRef.current === "hover"
    openSourceRef.current = null
    setOpen(false)
    if (hoverOpened) return
    buttonRef.current?.focus({ preventScroll: true })
  }

  // 用户停在这个分组里的任一页签时，分组行整行高亮，跟旁边那些普通页签行一样。
  const active = group.tabs.some((tab) => tab.matchPaths.includes(location))
  const colorClassName = active
    ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
    : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <button
          type="button"
          ref={buttonRef}
          onMouseEnter={opensOnHover ? openByHover : undefined}
          onMouseLeave={opensOnHover ? scheduleClose : undefined}
          onClick={openByActivation}
          aria-expanded={open}
          title={variant === "rail" ? group.name : undefined}
          aria-label={variant === "rail" ? group.name : undefined}
          className={cn(
            triggerClassName,
            colorClassName,
            // 展开态是 <button>，浏览器默认 text-align: center，会把文字推到
            // flex-1 的标签居中的位置；旁边的页签行是 <a>，本来就是左对齐。
            variant === "expanded" && "text-left",
          )}
        >
          {variant === "rail" ? (
            <group.Icon size={16} aria-hidden="true" />
          ) : (
            <>
              <group.Icon size={18} aria-hidden="true" className="shrink-0" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{group.name}</span>
              <ChevronRight
                size={14}
                aria-hidden="true"
                className="@max-[176px]:hidden shrink-0 text-[hsl(var(--muted-foreground))]"
              />
            </>
          )}
        </button>
      </PopoverAnchor>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={2}
        onMouseEnter={cancelScheduledClose}
        onMouseLeave={scheduleClose}
        // 悬停开合全程不碰焦点：鼠标从侧栏上划过不该把焦点拽进菜单，也不该在收起
        // 时把它塞给触发行。键盘/点击打开走 Popover 的默认策略（打开聚焦内容，
        // 于是 Tab 能接着往链接上走）。
        onOpenAutoFocus={(event) => {
          if (openSourceRef.current === "hover") event.preventDefault()
        }}
        onCloseAutoFocus={(event) => {
          if (openSourceRef.current === "hover") event.preventDefault()
        }}
        onEscapeKeyDown={closeAndRestoreFocus}
        // 点击触发行本身不算"外部点击"：不然点它会被判成 dismiss 收起来，和
        // onClick 里的开合打架。
        onPointerDownOutside={(event) => {
          if (buttonRef.current?.contains(event.target as Node)) event.preventDefault()
        }}
        className="w-44 gap-0 p-1"
      >
        {group.tabs.map((tab) => (
          <StoreNavGroupItem
            key={tab.id}
            tab={tab}
            active={tab.matchPaths.includes(location)}
            onNavigate={closeAndRestoreFocus}
          />
        ))}
      </PopoverContent>
    </Popover>
  )
}

function StoreNavGroupItem({
  tab,
  active,
  onNavigate,
}: {
  tab: ResolvedNavTab
  active: boolean
  onNavigate: () => void
}) {
  const className = cn(
    "flex items-center gap-[11px] rounded-[9px] px-[9px] py-2 text-[13px] outline-hidden",
    "hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
    active && "bg-sidebar-item-active text-[hsl(var(--foreground))]",
  )
  const content = (
    <>
      <tab.Icon size={16} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{tab.name}</span>
    </>
  )

  // 页签的打开方式仍以管理员配置为准：配成新开标签的，在这里也新开标签。
  // `aria-current` 让辅助技术知道用户正停在这一项上（跟旁边那些页签行一致）。
  return tab.openMode === "window" ? (
    <a href={tab.href} target="_blank" rel="noreferrer" className={className} onClick={onNavigate} aria-current={active ? "page" : undefined}>
      {content}
    </a>
  ) : (
    <Link href={tab.href} className={className} onClick={onNavigate} aria-current={active ? "page" : undefined}>
      {content}
    </Link>
  )
}
