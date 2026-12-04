import { Filter, Folder, FolderClosed, ListFilter, Plus, SlidersHorizontal } from "lucide-react"
import { usePortalContainer } from "@blade-hq/ui/lib/overlay-container"
import type { SidebarDisplay, SidebarView } from "@/stores/sidebar-view-store"
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuSub, DropdownMenuPortal,
  DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuItem,
} from "@blade-hq/ui/composites/dropdown-menu"

export function SidebarViewMenu({ view, onChange, allExpanded, onToggleGroups, onCreateGroup, groupsEnabled = true }: {
  view: SidebarView
  onChange: (change: Partial<SidebarView>) => void
  groupsEnabled?: boolean
  allExpanded: boolean
  onToggleGroups: () => void
  onCreateGroup: () => void
}) {
  const portalContainer = usePortalContainer()
  if (!groupsEnabled) {
    const next = view.display === "flat" ? "time" : "flat"
    return <button type="button" className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-sidebar-item-hover"
      onClick={() => onChange({ display: next })}>{next === "flat" ? "平铺" : "按时间"}</button>
  }
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <button type="button" aria-label="对话列表设置" title="对话列表设置" className="grid size-7 place-items-center rounded-md hover:bg-sidebar-item-hover data-[state=open]:bg-sidebar-item-active">
        <SlidersHorizontal size={15} />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" collisionPadding={8} className="w-52">
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><ListFilter />显示方式<span className="ml-auto text-xs text-muted-foreground">{{ groups: "按工作空间", time: "按时间", flat: "平铺" }[view.display]}</span></DropdownMenuSubTrigger>
        <DropdownMenuPortal container={portalContainer}>
          <DropdownMenuSubContent collisionPadding={8}>
            <DropdownMenuRadioGroup value={view.display} onValueChange={(display) => onChange({ display: display as SidebarDisplay })}>
              <DropdownMenuRadioItem value="groups">按工作空间</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="time">按时间</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="flat">平铺</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><Filter />会话筛选</DropdownMenuSubTrigger>
        <DropdownMenuPortal container={portalContainer}>
          <DropdownMenuSubContent collisionPadding={8}>
            <DropdownMenuCheckboxItem checked={view.showSdk} onCheckedChange={(showSdk) => onChange({ showSdk })}>显示 SDK 会话和文件夹</DropdownMenuCheckboxItem>
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      {view.display === "groups" ? <DropdownMenuItem onSelect={onToggleGroups}>
        {allExpanded ? <FolderClosed /> : <Folder />}{allExpanded ? "收起全部工作空间" : "展开全部工作空间"}
      </DropdownMenuItem> : null}
      <DropdownMenuItem onSelect={onCreateGroup}><Plus />新建工作空间</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}
