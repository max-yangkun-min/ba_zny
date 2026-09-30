import type { ChatGroupAsset, ChatGroupMember, ChatGroupTask } from "@blade-hq/agent-client/internal"

export const topicMembersKey = (id: string) => ["chat-groups", "members", id] as const
export const topicTasksKey = (id: string) => ["chat-groups", "tasks", id] as const
export const topicAssetsKey = (id: string) => ["chat-groups", "assets", id] as const
export const topicInputClass =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
export const topicButtonClass =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
export const memberName = (member: ChatGroupMember) =>
  member.display_name || member.username || member.user_id
export const topicRoleName = { owner: "所有者", editor: "可编辑", viewer: "只读" }
export const taskStatusName = { todo: "待开始", doing: "进行中", done: "已完成" }

export function sortTopicTasks(tasks: readonly ChatGroupTask[]): ChatGroupTask[] {
  const order = { doing: 0, todo: 1, done: 2 }
  return [...tasks].sort((a, b) => order[a.status] - order[b.status] || a.number - b.number)
}

export interface TopicAssetNode {
  path: string
  name: string
  isDirectory: boolean
  asset?: ChatGroupAsset
  children: TopicAssetNode[]
  fileCount: number
}

/** Explicit empty directories and file-implied ancestors share one tree. */
export function buildTopicAssetTree(items: readonly ChatGroupAsset[]): TopicAssetNode[] {
  const nodes = new Map<string, TopicAssetNode>()
  for (const asset of items) {
    const segments = asset.path.split("/").filter(Boolean)
    for (let index = 0; index < segments.length; index++) {
      const path = segments.slice(0, index + 1).join("/")
      const leaf = index === segments.length - 1
      const existing = nodes.get(path)
      if (!existing)
        nodes.set(path, {
          path,
          name: segments[index],
          isDirectory: !leaf || asset.is_dir,
          children: [],
          fileCount: 0,
        })
      if (leaf) nodes.get(path)!.asset = asset
    }
  }
  const roots: TopicAssetNode[] = []
  for (const node of nodes.values()) {
    const parentPath = node.path.slice(0, node.path.lastIndexOf("/"))
    const parent = node.path.includes("/") ? nodes.get(parentPath) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  const finish = (children: TopicAssetNode[]): number => {
    children.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
    return children.reduce((count, node) => {
      node.fileCount = node.isDirectory ? finish(node.children) : 1
      return count + node.fileCount
    }, 0)
  }
  finish(roots)
  return roots
}

export function topicAssetFolders(items: readonly ChatGroupAsset[]): string[] {
  const folders: string[] = []
  const visit = (nodes: TopicAssetNode[]) => {
    for (const node of nodes)
      if (node.isDirectory) {
        folders.push(node.path)
        visit(node.children)
      }
  }
  visit(buildTopicAssetTree(items))
  return folders
}

export function formatAssetSize(size: number): string {
  return size < 1024
    ? `${size} B`
    : size < 1024 * 1024
      ? `${(size / 1024).toFixed(1)} KB`
      : `${(size / 1024 / 1024).toFixed(1)} MB`
}
