import { app, shell } from "electron"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const DEFAULT_SERVER_URL = "https://agent.preview.bladeai.com.cn"

const SETTINGS_FILE = "settings.json"

export interface DesktopSettings {
  autoUpdate?: boolean
  serverUrl: string
}

function settingsPath(): string {
  return join(app.getPath("userData"), SETTINGS_FILE)
}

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
    return { serverUrl: url ?? fallback.serverUrl, ...(typeof parsed.autoUpdate === "boolean" ? { autoUpdate: parsed.autoUpdate } : {}) }
  } catch {
    return fallback
  }
}

export function saveSettings(settings: DesktopSettings): void {
  writeFileSync(settingsPath(), `${JSON.stringify({ serverUrl: settings.serverUrl, autoUpdate: settings.autoUpdate }, null, 2)}\n`, "utf8")
}

export function extensionFolder(): string {
  const localAppData = process.env.LOCALAPPDATA
  const base = localAppData?.trim() ? localAppData : app.getPath("userData")
  return join(base, "Blade", "browser-extension")
}

export function openExternal(url: string): void {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return
    void shell.openExternal(parsed.href).catch(() => {})
  } catch {
  }
}
