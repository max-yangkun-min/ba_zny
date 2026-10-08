import { app, shell } from "electron"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** 默认服务器地址；用户可在本地设置页修改并持久化。 */
export const DEFAULT_SERVER_URL = "https://agent.bladeai.com.cn"

/** 本地设置文件放在 userData 目录，随卸载保留（与安装目录隔离）。 */
const SETTINGS_FILE = "settings.json"

export interface DesktopSettings {
  /** 当前 Blade 服务器地址，只接受明确的 http/https URL。 */
  serverUrl: string
}

function settingsPath(): string {
  return join(app.getPath("userData"), SETTINGS_FILE)
}

/** 校验用户输入的服务器地址，返回规范化结果；非法输入返回 null。 */
export function normalizeServerUrl(input: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(input.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null
  }
  if (!parsed.hostname) {
    return null
  }
  // 去掉末尾斜杠，统一形态，避免「同地址」被误判为「已切换」。
  parsed.hash = ""
  parsed.search = ""
  return parsed.toString().replace(/\/$/, "")
}

export function loadSettings(): DesktopSettings {
  const fallback: DesktopSettings = { serverUrl: DEFAULT_SERVER_URL }
  try {
    const path = settingsPath()
    if (!existsSync(path)) {
      return fallback
    }
    const raw = readFileSync(path, "utf8")
    const parsed = JSON.parse(raw) as Partial<DesktopSettings>
    const url = typeof parsed.serverUrl === "string" ? normalizeServerUrl(parsed.serverUrl) : null
    return { serverUrl: url ?? fallback.serverUrl }
  } catch {
    // 设置文件损坏时退回默认地址，不阻塞启动。
    return fallback
  }
}

export function saveSettings(settings: DesktopSettings): void {
  // userData 目录由 Electron 保证存在；这里不额外创建，写入失败向上抛给调用方。
  writeFileSync(settingsPath(), `${JSON.stringify({ serverUrl: settings.serverUrl }, null, 2)}\n`, "utf8")
}

/**
 * 插件固定目录：`%LOCALAPPDATA%\Blade\browser-extension`。
 *
 * 设计约定不含客户端版本号——覆盖升级保留此路径，浏览器重新加载指向同一目录。
 * Electron 的 app.getPath 不提供 localAppData（只有 Roaming 的 appData），这里
 * 取 LOCALAPPDATA 环境变量；异常时退回 userData 兜底（仍不与安装/临时目录混）。
 */
export function extensionFolder(): string {
  const localAppData = process.env.LOCALAPPDATA
  const base = localAppData?.trim() ? localAppData : app.getPath("userData")
  return join(base, "Blade", "browser-extension")
}

/** 只把网页链接交给系统浏览器，拒绝本地文件和系统协议。 */
export function openExternal(url: string): void {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return
    void shell.openExternal(parsed.href).catch(() => {})
  } catch {
    // 无效链接不调用本机协议处理器。
  }
}
