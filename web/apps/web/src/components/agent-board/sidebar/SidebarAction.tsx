import type { ReactNode } from "react"

export function SidebarAction({
  collapsed,
  active = false,
  icon,
  label,
  onClick,
  trailing,
}: {
  collapsed: boolean
  active?: boolean
  icon: ReactNode
  label: string
  onClick: () => void
  trailing?: ReactNode
}) {
  if (!trailing) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`flex h-9 w-full items-center rounded-[8px] text-[13px] hover:bg-sidebar-item-hover ${
          collapsed ? "justify-center" : "gap-2 px-2.5"
        } ${active ? "bg-sidebar-item-active" : ""}`}
        title={label}
      >
        {icon}
        {!collapsed ? label : null}
      </button>
    )
  }
  // 带 trailing 的场景（比如"项目"旁边的在线服务徽标）需要一个独立可点的
  // 子元素，跟主按钮不能互相嵌套，所以外层换成不可点的 div，两块各自是
  // 真正的 <button>。
  return (
    <div
      className={`flex h-9 w-full items-center rounded-[8px] text-[13px] ${
        collapsed ? "justify-center" : "gap-1 px-1"
      } ${active ? "bg-sidebar-item-active" : ""}`}
    >
      <button
        type="button"
        onClick={onClick}
        className={`flex h-full min-w-0 flex-1 items-center rounded-[8px] hover:bg-sidebar-item-hover ${
          collapsed ? "justify-center" : "gap-2 px-1.5"
        }`}
        title={label}
      >
        {icon}
        {!collapsed ? <span className="truncate">{label}</span> : null}
      </button>
      {trailing}
    </div>
  )
}
