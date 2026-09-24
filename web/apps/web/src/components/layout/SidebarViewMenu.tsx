import { Filter, Folder, FolderClosed, ListFilter, Plus, SlidersHorizontal } from "lucide-react"
import { usePortalContainer } from "@blade-hq/ui/lib/overlay-container"
import type { SidebarDisplay, SidebarView } from "@/stores/sidebar-view-store"
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuSub, DropdownMenuPortal,
  DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuItem,
} from "@blade-hq/ui/composites/dropdown-menu"

export function SidebarViewMenu({ view, onChange, allExpanded, onToggleGroups, onCreateGroup }: {
  view: SidebarView
  onChange: (change: Partial<SidebarView>) => void
  allExpanded: boolean
  onToggleGroups: () => void
  onCreateGroup: () => void
}) {
  const portalContainer = usePortalContainer()
  // Keep pointer access to the hover sidebar while its menu is open.
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <button type="button" aria-label="对话列表设置" title="对话列表设置" className="grid size-7 place-items-center rounded-md hover:bg-sidebar-item-hover data-[state=open]:bg-sidebar-item-active">
        <SlidersHorizontal size={15} />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" collisionPadding={8} className="w-52">
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><ListFilter />显示方式<span className="ml-auto text-xs text-muted-foreground">{{ groups: "按分组", time: "按时间", flat: "不分组" }[view.display]}</span></DropdownMenuSubTrigger>
        <DropdownMenuPortal container={portalContainer}>
          <DropdownMenuSubContent collisionPadding={8}>
            <DropdownMenuRadioGroup value={view.display} onValueChange={(display) => onChange({ display: display as SidebarDisplay })}>
              <DropdownMenuRadioItem value="groups">按分组</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="time">按时间</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="flat">不分组</DropdownMenuRadioItem>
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
        {allExpanded ? <FolderClosed /> : <Folder />}{allExpanded ? "收起全部分组" : "展开全部分组"}
      </DropdownMenuItem> : null}
      <DropdownMenuItem onSelect={onCreateGroup}><Plus />新建分组</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}
