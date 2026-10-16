import { ChevronRight } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Link, useLocation } from "wouter"
import { cn } from "@/lib/utils"
import type { NavStoreGroup, ResolvedNavTab } from "@/lib/nav-tabs"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"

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
  variant: "rail" | "expanded"
  triggerClassName: string
}

export function StoreNavGroup({ group, variant, triggerClassName }: StoreNavGroupProps) {
  const [location] = useLocation()
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<number | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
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

  const opensOnHover = variant === "expanded"

  const openByHover = () => {
    if (!open) openSourceRef.current = "hover"
    cancelScheduledClose()
    setOpen(true)
  }

  const openByActivation = (event: React.MouseEvent<HTMLButtonElement>) => {
    const keyboardInitiated = event.detail === 0
    cancelScheduledClose()
    if (keyboardInitiated) {
      openSourceRef.current = "activation"
      setOpen(true)
      return
    }
    if (open && openSourceRef.current === "hover") {
      openSourceRef.current = "activation"
      return
    }
    openSourceRef.current = open ? null : "activation"
    setOpen((previous) => !previous)
  }

  const closeAndRestoreFocus = () => {
    const hoverOpened = openSourceRef.current === "hover"
    openSourceRef.current = null
    setOpen(false)
    if (hoverOpened) return
    buttonRef.current?.focus({ preventScroll: true })
  }

  const active = group.tabs.some((tab) => tab.matchPaths.includes(location))
  const colorClassName = active
    ? "bg-sidebar-item-active text-foreground"
    : "text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground"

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
            variant === "expanded" && "w-full text-left",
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
                className="@max-[176px]:hidden shrink-0 text-muted-foreground"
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
        onOpenAutoFocus={(event) => {
          if (openSourceRef.current === "hover") event.preventDefault()
        }}
        onCloseAutoFocus={(event) => {
          if (openSourceRef.current === "hover") event.preventDefault()
        }}
        onEscapeKeyDown={closeAndRestoreFocus}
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
    "hover:bg-sidebar-item-hover hover:text-foreground",
    active && "bg-sidebar-item-active text-foreground",
  )
  const content = (
    <>
      <tab.Icon size={16} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{tab.name}</span>
    </>
  )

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
