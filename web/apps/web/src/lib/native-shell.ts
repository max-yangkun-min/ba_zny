/**
 * 原生壳（Capacitor）适配。
 *
 * 壳加载的是远程页面，Capacitor 会往 WebView 注入 `window.Capacitor` 全局对象，
 * 所以这里通过全局对象访问插件，不给 apps/web 增加 `@capacitor/*` 依赖——
 * 在普通浏览器里这些代码是惰性的空操作。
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
