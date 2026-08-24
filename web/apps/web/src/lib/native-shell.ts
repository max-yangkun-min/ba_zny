/**
 * 原生壳（Capacitor）适配。
 *
 * 壳加载的是远程页面，Capacitor 会往 WebView 注入 `window.Capacitor` 全局对象，
 * 所以这里通过全局对象访问插件，不给 apps/web 增加 `@capacitor/*` 依赖——
 * 在普通浏览器里这些代码是惰性的空操作。
 */

/**
 * 后台停留超过这个时长再回前台就重载。
 *
 * 壳只加载远程页面，前端发版后重开 App 即最新；但 App 从后台恢复时 WebView 不会
 * 重新加载，用户可能挂着旧版跑很久。这是「壳很薄所以几乎不用升级」这个策略能成立
 * 的前提之一。
 */
const RELOAD_AFTER_BACKGROUND_MS = 30 * 60 * 1000

type AppPlugin = {
  addListener: (event: "appStateChange", callback: (state: { isActive: boolean }) => void) => void
}

type CapacitorGlobal = {
  isNativePlatform?: () => boolean
  Plugins?: { App?: AppPlugin }
}

function getCapacitor(): CapacitorGlobal | undefined {
  if (typeof window === "undefined") {
    return undefined
  }
  return (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor
}

/** 是否运行在原生壳内。浏览器里恒为 false。 */
export function isNativeShell(): boolean {
  return Boolean(getCapacitor()?.isNativePlatform?.())
}

export function setupNativeShell(): void {
  const app = getCapacitor()?.Plugins?.App
  if (!isNativeShell() || !app) {
    return
  }

  let backgroundedAt: number | null = null
  app.addListener("appStateChange", ({ isActive }) => {
    if (!isActive) {
      backgroundedAt = Date.now()
      return
    }
    const since = backgroundedAt
    backgroundedAt = null
    window.dispatchEvent(new Event("blade:app-active"))
    if (since !== null && Date.now() - since > RELOAD_AFTER_BACKGROUND_MS) {
      window.location.reload()
    }
  })
}
