// 最小版客户端单例，只为让这个模板开箱能跑。
//
// **正式项目要用 connect-blade-agent-frontend 的 references/react.md 那一版替换掉本文件。**
// 那一版才是权威：地址校验（拒绝带路径/凭据的地址、拒绝 host.docker.internal）、
// 存储不可用时的降级、无效地址的提示文案，这里都没有。本文件只做到"能改地址、能连上"。
import { BladeClient } from "@blade-hq/agent-client"

// 开发时替换成整体提示词给出的真实浏览器访问地址；没有就留空，由用户在界面上填。
const DEFAULT_BA_URL = ""
// 换成你自己应用的稳定 ID，避免同源预览的多个应用互相覆盖。
const STORAGE_KEY = "blade-app:order-assistant:ba-url"

function normalize(raw: string): string {
  const url = new URL(raw.trim())
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("服务地址只支持 HTTP 或 HTTPS")
  return url.origin
}

function load(): string {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(STORAGE_KEY)
  } catch {
    // 存储不可用时退回默认值，界面仍然可以填
  }
  for (const candidate of [saved, DEFAULT_BA_URL]) {
    if (!candidate) continue
    try {
      return normalize(candidate)
    } catch {
      // 存的地址无效就往下试默认值
    }
  }
  return ""
}

export const baUrl = load()

// 一个地址只创建一个 client；地址没配好时是 null，界面照样要能渲染出来让用户填。
export const client: BladeClient | null = baUrl ? new BladeClient({ baseUrl: baUrl }) : null

export function saveBaUrl(value: string): void {
  localStorage.setItem(STORAGE_KEY, normalize(value))
  // 刷新页面按新地址重建单例，不要在事件里再 new 一个 BladeClient
  location.reload()
}

export function resetBaUrl(): void {
  localStorage.removeItem(STORAGE_KEY)
  location.reload()
}
