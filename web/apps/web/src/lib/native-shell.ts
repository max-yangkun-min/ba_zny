import { apiFetch, getBaseUrl } from "@/agent"
import { toast } from "sonner"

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
  getInfo?: () => Promise<{ version: string; build: string }>
}

type CapacitorGlobal = {
  isNativePlatform?: () => boolean
  getPlatform?: () => string
  Plugins?: { App?: AppPlugin }
}

type MobileRelease = {
  android: { version: string | null } | null
  ios: { min_version?: string } | null
}

/** 逐段比较点分版本号；缺失的段按 0 处理。a 更新时返回正数。 */
function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0)
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  return 0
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

/**
 * 检查壳自身是否需要更新，只提示、不代劳安装。
 *
 * 不做 App 内下载安装：Android 覆盖安装会强制校验签名一致，中间人替换的包根本装不上，
 * 比自己算 SHA256 更强；而那套原生代码会让壳变厚，改一次就要重新发包。
 * iOS 则根本无法自升级，只能引导去 TestFlight。
 *
 * 需要 BladeClient 已完成 bootstrap，因此由调用方在配置就绪后触发。
 */
export async function checkForAppUpdate(): Promise<void> {
  const capacitor = getCapacitor()
  if (!isNativeShell()) {
    return
  }

  const info = await capacitor?.Plugins?.App?.getInfo?.()
  if (!info?.version) {
    return
  }

  let release: MobileRelease
  try {
    release = await apiFetch<MobileRelease>("/api/mobile/release")
  } catch {
    // 版本检查失败不应打扰用户，静默跳过
    return
  }

  const platform = capacitor?.getPlatform?.()

  if (platform === "android") {
    const latest = release.android?.version
    if (latest && compareVersions(latest, info.version) > 0) {
      toast.info(`有新版本 ${latest}`, {
        description: "下载完成后，在通知栏点一下即可安装",
        duration: 20000,
        action: {
          label: "下载",
          onClick: () => {
            // 跳到安装包地址，由壳的 DownloadListener 转交系统下载管理器。
            // 走固定的 latest.apk 而不是清单里的具体文件名，这样即使这段前端代码
            // 是旧版本，拿到的也始终是最新包。
            window.location.href = new URL(
              "/api/mobile/latest.apk",
              getBaseUrl() || window.location.origin,
            ).toString()
          },
        },
      })
    }
    return
  }

  if (platform === "ios") {
    const minimum = release.ios?.min_version
    if (minimum && compareVersions(minimum, info.version) > 0) {
      // iOS 装不了旧版之外的东西，低于最低版本时必须挡住，不给关闭
      toast.error("当前版本过旧，请更新后继续使用", {
        description: "打开 TestFlight 安装最新版本",
        duration: Number.POSITIVE_INFINITY,
        dismissible: false,
      })
    }
  }
}
