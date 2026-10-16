
const RELOAD_GUARD_KEY = "blade:stale-chunk-reload-at"
const RELOAD_GUARD_WINDOW_MS = 10_000

const STALE_CHUNK_ERROR_PATTERNS = [
  "Failed to fetch dynamically imported module",
  "Importing a module script failed",
  "error loading dynamically imported module",
  "'text/html' is not a valid JavaScript MIME type",
]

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
  }

  if (lastReloadAt && Date.now() - lastReloadAt < RELOAD_GUARD_WINDOW_MS) {
    return false
  }

  try {
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()))
  } catch {
  }
  window.location.reload()
  return true
}

export function requireChunkModule<T>(module: T | null | undefined): T {
  if (!module) {
    const error = new Error("chunk 模块未加载：预加载失败被静默刷新兜住，动态 import 会 resolve 成空")
    error.name = "ChunkLoadError"
    throw error
  }
  return module
}

/**
 * chunk 加载的上界。
 *
 * 半开连接下取 chunk 的请求可能永不 settle（index.html 的埋点引导记录过同一类故障），
 * 此时既不会 resolve 也不会 reject：导航停在上一页、点什么都没反应，重试也复用同一个
 * 卡住的 Promise。这里给它一个上界，超时按「加载失败」处理——可重试、可上报、能被
 * `isStaleChunkError` 认出来。
 */
export const CHUNK_LOAD_TIMEOUT_MS = 15_000

export function withChunkLoadTimeout<T>(load: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `chunk 加载超时（${label}）：请求在 ${CHUNK_LOAD_TIMEOUT_MS}ms 内没有返回`,
      )
      error.name = "ChunkLoadError"
      reject(error)
    }, CHUNK_LOAD_TIMEOUT_MS)
  })

  return Promise.race([load, timeout]).finally(() => clearTimeout(timer))
}

export function registerStaleChunkReload(): void {
  window.addEventListener("vite:preloadError", (event) => {
    if (reloadForStaleChunk()) {
      event.preventDefault()
    }
  })
}
