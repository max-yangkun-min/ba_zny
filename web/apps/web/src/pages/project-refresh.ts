export type ProjectTabForRefresh = "chat" | "board" | "code" | "git" | "publish" | string

export function projectRefetchInterval({
  activeTab,
  hasRepo,
}: {
  activeTab: ProjectTabForRefresh
  hasRepo: boolean
}): false | number {
  return activeTab === "code" && !hasRepo ? 2_000 : false
}

export function shouldRefetchProjectOnCodeTab({
  activeTab,
  hasRepo,
}: {
  activeTab: ProjectTabForRefresh
  hasRepo: boolean
}): boolean {
  return activeTab === "code" && !hasRepo
}
