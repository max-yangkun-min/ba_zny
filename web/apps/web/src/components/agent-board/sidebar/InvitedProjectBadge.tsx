import { factoryProjectOwnerLabel, isInvitedFactoryProject } from "./session-tree"

/**
 * 「<创建者>的项目」标签。
 *
 * 侧栏有三个入口能列到项目：主列表、收起态的「历史项目」悬浮层、搜索结果。
 * 三处都要标，漏一处就会出现"同一个项目在主列表说别人邀请、在搜索里跟自己的
 * 项目长得一样"——判据和样式都收在这里，别在各入口各写一份。
 *
 * `size` 区分主列表（`xs`，跟对话名同级）和另外两个入口（`sm`，项目名更大）。
 */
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
        // 用 -ml 抵掉父级 gap：标签跟名字是一体的，那段空隙会把它推得像另一个列。
        "shrink-0 truncate rounded-full bg-[hsl(var(--swf-info-soft))] font-medium text-[hsl(var(--swf-info))]",
        size === "xs" ? "-ml-1.5 max-w-[8rem] px-1.5 py-0.5 text-[10px]" : "max-w-[9rem] px-1.5 py-0.5 text-[11px]",
      ].join(" ")}
      title={`这个项目由 ${factoryProjectOwnerLabel(project)} 创建，你以协作成员身份加入`}
    >
      {factoryProjectOwnerLabel(project)}的项目
    </span>
  )
}
