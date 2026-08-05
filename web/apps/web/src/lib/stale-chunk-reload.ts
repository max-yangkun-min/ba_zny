// 前端重新构建后，哈希会变、旧 chunk 文件被删除。已经打开的旧标签页在导航到
// 尚未加载的懒加载路由时，会去拉一个已不存在的 chunk，触发
// "Failed to fetch dynamically imported module"。此时静默刷新一次即可拿到新版本。
//
// 用 sessionStorage 存上次自动刷新时间戳做防抖：短时间内只自动刷新一次，
// 避免真正持续的 404（而非发版）导致无限刷新。

const RELOAD_GUARD_KEY = "blade:stale-chunk-reload-at"
const RELOAD_GUARD_WINDOW_MS = 10_000

const STALE_CHUNK_ERROR_PATTERNS = [
  "Failed to fetch dynamically imported module",
  "Importing a module script failed",
  "error loading dynamically imported module",
  "'text/html' is not a valid JavaScript MIME type",
]

/** 判断一个错误是否是「旧标签页拉不到新 chunk」这类可刷新恢复的错误。 */
export function isStaleChunkError(error: unknown): boolean {
  if (!error) {
    return false
  }
  const name = typeof error === "object" && "name" in error ? String(error.name) : ""
  if (name === "ChunkLoadError") {
    return true
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : ""
  return STALE_CHUNK_ERROR_PATTERNS.some((pattern) => message.includes(pattern))
}

/**
 * 触发一次受防抖保护的自动刷新。
 * @returns 是否发起了刷新；若因防抖窗口内已刷新过而跳过，返回 false，
 *   调用方可据此决定是否回退到崩溃页展示。
 */
export function reloadForStaleChunk(): boolean {
  let lastReloadAt = 0
  try {
    lastReloadAt = Number(window.sessionStorage.getItem(RELOAD_GUARD_KEY)) || 0
  } catch {
    // sessionStorage 不可用时不做防抖，直接允许刷新一次
  }

  if (lastReloadAt && Date.now() - lastReloadAt < RELOAD_GUARD_WINDOW_MS) {
    return false
  }

  try {
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()))
  } catch {
    // 忽略写入失败
  }
  window.location.reload()
  return true
}

/** 注册 Vite 的动态导入预加载失败事件，命中即静默刷新。 */
export function registerStaleChunkReload(): void {
  window.addEventListener("vite:preloadError", (event) => {
    // 阻止 Vite 默认把错误重新抛出，避免落到全局崩溃处理
    event.preventDefault()
    reloadForStaleChunk()
  })
}
