import { canDeleteFactoryProject } from "@/components/agent-board/sidebar/session-tree"
import type { FactoryProject } from "@/lib/factory-projects"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Download, Info, MoreHorizontal, Pencil, Pin, Trash2 } from "lucide-react"

export type ProjectAction = "pin" | "rename" | "info" | "export" | "delete"

export function ProjectActionsMenu({
  project,
  currentUserId,
  onAction,
  className,
}: {
  project: Pick<FactoryProject, "name" | "user_id"> & { is_favorite?: boolean }
  currentUserId?: string
  onAction: (action: ProjectAction) => void
  className: string
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={className} title="项目操作" aria-label={`${project.name} 项目操作`}>
          <MoreHorizontal size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">
        <DropdownMenuItem onSelect={() => onAction("pin")}>
          <Pin size={14} fill={project.is_favorite ? "currentColor" : "none"} />
          {project.is_favorite ? "取消置顶" : "置顶项目"}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onAction("rename")}>
          <Pencil size={14} />
          重命名
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onAction("info")}>
          <Info size={14} />
          项目信息
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onAction("export")}>
          <Download size={14} />
          导出项目
        </DropdownMenuItem>
        {canDeleteFactoryProject(project.user_id, currentUserId) ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onAction("delete")}>
              <Trash2 size={14} />
              删除项目
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
