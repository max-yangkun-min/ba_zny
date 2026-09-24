import type { TabInfo } from "./browser-api"

// 清晰度档位（存 localStorage）。'auto'=自适应，数字=固定 JPEG 质量。
export type Quality = number | "auto"
export const QKEY = "blade.browser.quality"
export const QUALITY_OPTS: { label: string; value: Quality }[] = [
  { label: "自适应", value: "auto" },
  { label: "标清", value: 50 },
  { label: "高清", value: 80 },
  { label: "超清", value: 95 },
]

export const DESKTOP_VIEWPORT = { w: 1280, h: 800 }

export const BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE =
  '当前浏览器由AI操作，请先点右下角的"接管"按钮，中断AI的操作，再切换标签页'

export function isTerminalBrowserStreamError(message: { type?: string; code?: string }): boolean {
  return message.type === "error" && message.code === "first_frame_timeout"
}

export function isRetryableBrowserStreamError(message: { type?: string; code?: string }): boolean {
  return message.type === "error" && message.code === "recording_front_busy"
}

// 接管心跳间隔：必须明显小于 browserd 那边的租约 TTL（human_control.go 的
// manualControlLeaseTTL=90s），留够容忍一到两次心跳因网络抖动没送到的余量，
// TTL 本身还要再兜住浏览器后台标签页节流把这个间隔拖成约 60s 一次的最坏情况
// （见 human_control.go 的注释）。
export const MANUAL_CONTROL_HEARTBEAT_MS = 8000

export function fmtRecordingTime(elapsedMs: number) {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

export function fmtRate(bytesPerSec: number) {
  if (bytesPerSec >= 1 << 20) return `${(bytesPerSec / (1 << 20)).toFixed(1)} MB/s`
  return `${Math.round(bytesPerSec / 1024)} KB/s`
}

export function buildControllerId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `browser-mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// 接管期间把 controller id 存进 sessionStorage 的 key——只在这个标签页内、
// 刷新前有效（跟 sessionStorage 本身的生命周期一致）。见 controllerIdRef 的
// 注释：这是为了让刷新页面后的重新挂载能认出"这可能是上一个实例留下的、
// 没来得及释放的租约"。
export function controllerStorageKey(sessionId: string) {
  return `blade-browser-mirror-controller:${sessionId}`
}

// 判断这次页面加载是不是真的"刷新"（F5/Ctrl+R/地址栏回车重载），不是"复制
// 标签页"或者带 opener 打开的同源新标签——后两种浏览器同样会把 sessionStorage
// 整份复制给新标签，如果不加这层区分，controllerIdRef 的复用逻辑会把复制出来
// 的新标签也当成"上一个实例被刷新打断"，误读到原标签正在用的 controller id，
// 挂载时补发的 stop 会把原标签正在生效的接管撤销掉，两个标签还会从此共用
// 同一个 id、互相影响退出（Codex review 抓到的真实 bug）。Navigation Timing
// API 能区分这两种加载方式：真刷新的 entry.type 是 "reload"，复制/新开标签
// 是 "navigate"。查不到时保守当作"不是刷新"，退化成旧行为的安全版本（生成
// 全新 id，不复用，顶多刷新页面时接管卡到租约过期，不会误撤别的标签）。
export function isPageReload(): boolean {
  try {
    const entries = performance.getEntriesByType("navigation")
    const entry = entries[0] as PerformanceNavigationTiming | undefined
    return entry?.type === "reload"
  } catch {
    return false
  }
}

// browserd 自带导航主页的 URL 形如 http://127.0.0.1:<port>/home；地址栏显示为空。
export function isHomeUrl(u: string): boolean {
  return /^https?:\/\/127\.0\.0\.1:\d+\/home$/.test(u)
}

// 地址栏自适应 http/https：本机/内网默认 http，其余默认 https。
export function smartUrl(input: string): string {
  const s = input.trim()
  if (/^[a-z]+:\/\//i.test(s)) return s
  const host = s.split("/")[0].split(":")[0].toLowerCase()
  const local =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  return (local ? "http://" : "https://") + s
}

// Chrome 的 /json 是「最近激活在前」，不能直接当渲染序，否则新标签会插到最前面。
// 维持稳定的客户端顺序：已有 tab 保持原位；新 tab 追加末尾（符合浏览器习惯，新页在右）。
// incoming 越新越靠前，逆序遍历新 tab → 越新越靠后，冷启动 prev 为空时也对（先打开的在左）。
export function mergeTabs(prev: TabInfo[], incoming: TabInfo[]): TabInfo[] {
  const byId = new Map(incoming.map((t) => [t.id, t]))
  const out: TabInfo[] = []
  for (const p of prev) {
    const cur = byId.get(p.id)
    if (cur) {
      out.push(cur)
      byId.delete(p.id)
    }
  }
  const fresh = incoming.filter((t) => byId.has(t.id))
  for (let i = fresh.length - 1; i >= 0; i--) out.push(fresh[i])
  return out
}
