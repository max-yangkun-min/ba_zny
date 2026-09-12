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

/**
 * 动态 import 拿到的模块对象为空。
 *
 * `vite:preloadError` 被 preventDefault 时（也就是我们正在静默刷新），Vite 的预加载
 * helper 会让动态 import **resolve 成 undefined 而不是 reject**。直接读它的导出会抛一个
 * 通用 TypeError：既不被 `isStaleChunkError` 认出来，也不是可重试的失败——于是「旧标签页
 * + 发版」这条本该静默刷新的路径会变成崩溃页，还给 Sentry 报一条假异常。
 *
 * 统一在这里把它翻译成可识别的 chunk 加载失败：`isStaleChunkError` 认这个名字，
 * 调用方的重试逻辑也照常工作。
 */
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
  // tsconfig 的 lib 还不到 es2024，拿不到 Promise.withResolvers，只能用 executor 形态。
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `chunk 加载超时（${label}）：请求在 ${CHUNK_LOAD_TIMEOUT_MS}ms 内没有返回`,
      )
      error.name = "ChunkLoadError"
      reject(error)
    }, CHUNK_LOAD_TIMEOUT_MS)
  })

  // 清理挂在 race 的结果上：`load.finally(...)` 会派生一个同样 reject 的 Promise，
  // 没人接它就会多出一条 unhandledrejection——每次 chunk 失败都刷一条全局错误。
  return Promise.race([load, timeout]).finally(() => clearTimeout(timer))
}

/** 注册 Vite 的动态导入预加载失败事件。命中即静默刷新一次拿到新版本。 */
export function registerStaleChunkReload(): void {
  window.addEventListener("vite:preloadError", (event) => {
    // 只有在真的发起了刷新时才阻止默认行为。
    //
    // 无条件 preventDefault 会把错误整个吞掉：防抖窗口内已经刷过一次（真正持续的 404、
    // CDN/静态目录故障，而不是发版）时刷新被跳过，而调用方的动态 import 既不会 reject
    // 也拿不到模块，页面就永久停在骨架或上一页，既没有错误反馈也没有重试入口。
    // 不阻止时错误照常冒泡，交给 AppCrashBoundary 展示崩溃页并给出「刷新」按钮。
    if (reloadForStaleChunk()) {
      event.preventDefault()
    }
  })
}
