/** 聊天页的会话列表由侧栏分页查询维护，不需要同步全量 Zustand 列表。 */
export function usesPagedSessionList(pathname: string | undefined): boolean {
  return pathname === "/" || pathname === "/chat" || Boolean(pathname?.startsWith("/chat/"))
}

/** 从分页聊天页或管理页进入依赖完整 session store 的页面时补做对账。 */
export function shouldReconcileSessions(previousPath: string, path: string): boolean {
  const isAdminPage = (value: string) => value === "/admin" || value.startsWith("/admin/")
  return (
    (usesPagedSessionList(previousPath) || isAdminPage(previousPath)) &&
    !usesPagedSessionList(path) &&
    !isAdminPage(path)
  )
}
