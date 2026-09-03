import type { PublishedAppStatus } from "@/agent"

/**
 * 已发布应用（自有应用）的展示判定，PublishedAppsPage 与导航「应用市场」页签共用。
 *
 * 注意本文件有两套互不通用的 URL 规约：
 * - resolveAppUrl：自有应用，后端在 url 里放 `{HOST}` 占位符，替换成浏览器 hostname；
 * - resolveMarketServiceUrl：blade-os 市场应用，public_url 优先，否则把回环地址
 *   换成浏览器 hostname（对齐 blade-os 前端 resolveServiceUrl 的语义）。
 */
export function resolveAppUrl(url: string): string {
  if (typeof window === "undefined") return url
  // 替换全部占位符：链接页签可能在 query 里再带一次 {HOST}（如 return 参数），
  // 只换第一处会把字面占位符发给目标站。
  return url.replaceAll("{HOST}", window.location.hostname)
}

export const PUBLISHED_APP_STATUS_LABELS: Record<PublishedAppStatus, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
}

export const PUBLISHED_APP_STATUS_CLASS: Record<PublishedAppStatus, string> = {
  running:
    "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.3)]",
  restarting:
    "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
  exited: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] ring-[hsl(var(--border))]",
}

export function resolveMarketServiceUrl(serviceUrl: string, publicUrl: string): string {
  if (publicUrl) return publicUrl
  if (!serviceUrl || typeof window === "undefined") return serviceUrl
  try {
    const parsed = new URL(serviceUrl)
    if (["127.0.0.1", "localhost", "0.0.0.0"].includes(parsed.hostname)) {
      parsed.hostname = window.location.hostname
      return parsed.toString()
    }
  } catch {
    return serviceUrl
  }
  return serviceUrl
}
