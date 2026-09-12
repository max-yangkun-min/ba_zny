export type ProjectTabForRefresh = "chat" | "board" | "code" | "git" | "publish" | string

/**
 * 之前只在 "code" 标签页轮询——全新项目刚创建、后端项目记录还没落库时，
 * 第一次请求会 404，用户如果停在别的标签页（比如 chat）就完全不会自动
 * 重试，项目名会一直卡在占位态，直到用户手动切到 code 标签页。项目数据
 * 还没到手这件事跟用户当前停在哪个标签页无关，不该用标签页当轮询开关。
 */
export function projectRefetchInterval({
  hasRepo,
}: {
  activeTab?: ProjectTabForRefresh
  hasRepo: boolean
}): false | number {
  return !hasRepo ? 2_000 : false
}

export function shouldRefetchProjectOnCodeTab({
  hasRepo,
}: {
  activeTab?: ProjectTabForRefresh
  hasRepo: boolean
}): boolean {
  return !hasRepo
}
