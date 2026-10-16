// 最小版客户端单例，只为让这个模板开箱能跑。
//
// **正式项目要用 connect-blade-agent-frontend 的 references/react.md 那一版替换掉本文件。**
// 那一版才是权威：地址校验（拒绝带路径/凭据的地址、拒绝 host.docker.internal）、
// 存储不可用时的降级、无效地址的提示文案，这里都没有。本文件只做到"能改地址、能连上"。
import { BladeClient } from "@blade-hq/agent-client"

// 开发时替换成整体提示词给出的真实浏览器访问地址；没有就留空，由用户在界面上填。
const DEFAULT_BA_URL = ""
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
  }
  for (const candidate of [saved, DEFAULT_BA_URL]) {
    if (!candidate) continue
    try {
      return normalize(candidate)
    } catch {
    }
  }
  return ""
}

export const baUrl = load()

export const client: BladeClient | null = baUrl ? new BladeClient({ baseUrl: baUrl }) : null

export function saveBaUrl(value: string): void {
  localStorage.setItem(STORAGE_KEY, normalize(value))
  location.reload()
}

export function resetBaUrl(): void {
  localStorage.removeItem(STORAGE_KEY)
  location.reload()
}
