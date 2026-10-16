import { factoryProjectOwnerLabel, isInvitedFactoryProject } from "./session-tree"

export function InvitedProjectBadge({
  project,
  currentUserId,
  size = "xs",
}: {
  project: { user_id?: string | null; owner_display_name?: string | null; owner_username?: string | null }
  currentUserId?: string | null
  size?: "xs" | "sm"
}) {
  if (!isInvitedFactoryProject(project.user_id ?? undefined, currentUserId ?? undefined)) return null
  return (
    <span
      className={[
        "shrink-0 truncate rounded-full bg-[hsl(var(--swf-info-soft))] font-medium text-[hsl(var(--swf-info))]",
        size === "xs" ? "-ml-1.5 max-w-[8rem] px-1.5 py-0.5 text-[10px]" : "max-w-[9rem] px-1.5 py-0.5 text-[11px]",
      ].join(" ")}
      title={`这个项目由 ${factoryProjectOwnerLabel(project)} 创建，你以协作成员身份加入`}
    >
      {factoryProjectOwnerLabel(project)}的项目
    </span>
  )
}
