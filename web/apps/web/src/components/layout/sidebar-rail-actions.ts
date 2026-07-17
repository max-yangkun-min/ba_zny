export const SIDEBAR_RAIL_ACTIONS = [
  { id: "new-chat", label: "新建对话", href: "/chat" },
  { id: "search-history", label: "搜索历史", href: "/chat?focus=history-search" },
  { id: "projects", label: "软件工厂", href: "/projects" },
  { id: "scheduled", label: "定时任务", href: "/scheduled" },
] as const

export type SidebarRailActionId = (typeof SIDEBAR_RAIL_ACTIONS)[number]["id"]
