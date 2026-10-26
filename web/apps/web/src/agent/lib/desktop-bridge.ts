
import { apiFetch, apiFetchResponse } from "../api/client"

interface DesktopBridgeLike {
  startLogin(): Promise<void>
  cancelLogin(): Promise<void>
  nativeFrame: boolean
  getServer(): Promise<{ url: string; source: "user" | "default" }>
  connectMachine(identity: { userId: string; daemonKey: string }): Promise<void>
  disconnectMachine(): Promise<void>
  getMachineStatus(): Promise<{ state: "idle" | "connecting" | "connected" | "disconnected" | "failed"; pid: number | null; detail?: string }>
  prepareExtension(zipBytes: Uint8Array): Promise<void>
  getExtensionStatus(): Promise<{ state: string; buildId?: string; detail?: string }>
  openExtensionFolder(): Promise<void>
  getExtensionFolder(): Promise<string>
  copyExtensionFolder(): Promise<void>
  openExtensionBrowser(browser: "chrome" | "edge"): Promise<void>
  windowMinimize(): Promise<void>
  windowToggleMaximize(): Promise<{ maximized: boolean }>
  windowClose(): Promise<void>
  windowIsMaximized(): Promise<boolean>
  onWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void
}

export async function getDesktopMachineStatus(): Promise<{
  state: "idle" | "connecting" | "connected" | "disconnected" | "failed"
  pid: number | null
  detail?: string
} | null> {
  const b = bridge()
  return b ? b.getMachineStatus() : null
}

function bridge(): DesktopBridgeLike | null {
  const desktop = (window as { desktop?: DesktopBridgeLike }).desktop
  return desktop ?? null
}

export async function getDesktopServer(): Promise<{ url: string; source: "user" | "default" } | null> {
  const b = bridge()
  return b ? b.getServer() : null
}

export function isDesktopClient(): boolean {
  return bridge() !== null
}

export function usesCustomTitleBar(): boolean {
  const desktop = bridge()
  return desktop !== null && !desktop.nativeFrame
}

export async function connectMachineAfterAuth(userId: string, isCurrentIdentity: () => boolean): Promise<void> {
  const b = bridge()
  if (!b || !isCurrentIdentity()) {
    return
  }
  const { key } = await apiFetch<{ key: string | null }>("/api/daemon/key/ensure", {
    method: "POST",
  })
  if (!key || !isCurrentIdentity()) {
    return
  }
  await b.connectMachine({ userId, daemonKey: key })
}

export async function disconnectMachineForAuth(): Promise<void> {
  const b = bridge()
  if (!b) {
    return
  }
  await b.disconnectMachine()
}

export async function prepareExtensionPackage(): Promise<{ state: string; buildId?: string; detail?: string } | null> {
  const b = bridge()
  if (!b) {
    return null
  }
  const response = await apiFetchResponse("/api/browser/extension.zip")
  if (!response.ok) {
    const reason = response.status === 401 || response.status === 403
      ? "登录状态已失效，请重新登录后再更新插件"
      : response.status === 404
        ? "当前服务器没有提供浏览器插件包"
        : response.status >= 500
          ? "服务器暂时无法提供插件包，请稍后重试"
          : `服务器返回错误（${response.status}）`
    throw new Error(`下载插件包失败：${reason}`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  await b.prepareExtension(bytes)
  const status = await b.getExtensionStatus()
  if (status.state === "failed") {
    throw new Error(status.detail || "浏览器插件更新失败，旧版本仍然保留")
  }
  return status
}

export async function getExtensionStatus(): Promise<{ state: string; buildId?: string; detail?: string } | null> {
  const b = bridge()
  if (!b) {
    return null
  }
  return b.getExtensionStatus()
}

export async function getBrowserExtensionConnection(): Promise<{
  online: boolean
  clients: Array<{ client_id: string; connected_at: string; build_id?: string | null }>
} | null> {
  if (!bridge()) return null
  return apiFetch("/api/browser/clients")
}

export async function openExtensionFolder(): Promise<void> {
  const b = bridge()
  if (b) await b.openExtensionFolder()
}

export async function getExtensionFolder(): Promise<string | null> {
  const b = bridge()
  return b ? b.getExtensionFolder() : null
}

export async function copyExtensionFolder(): Promise<void> {
  const b = bridge()
  if (b) await b.copyExtensionFolder()
}

export async function openExtensionBrowser(browser: "chrome" | "edge"): Promise<void> {
  const b = bridge()
  if (b) await b.openExtensionBrowser(browser)
}

export async function minimizeWindow(): Promise<void> {
  const b = bridge()
  if (b) await b.windowMinimize()
}

export async function toggleMaximizeWindow(): Promise<boolean> {
  const b = bridge()
  if (!b) return false
  const { maximized } = await b.windowToggleMaximize()
  return maximized
}

export async function closeWindow(): Promise<void> {
  const b = bridge()
  if (b) await b.windowClose()
}

export async function isWindowMaximized(): Promise<boolean> {
  const b = bridge()
  if (!b) return false
  return b.windowIsMaximized()
}

export function onWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void {
  const b = bridge()
  if (!b) return () => undefined
  return b.onWindowMaximizedChanged(callback)
}

export function extensionReadyState(params: {
  preparedBuildId?: string
  online: boolean
  connectedBuildId?: string | null
}): "prepared" | "connected" | "updated" | "idle" {
  if (!params.online) {
    return params.preparedBuildId ? "prepared" : "idle"
  }
  if (params.preparedBuildId && params.connectedBuildId && params.preparedBuildId === params.connectedBuildId) {
    return "updated"
  }
  return "connected"
}

export async function startDesktopLogin(): Promise<void> {
  await bridge()?.startLogin()
}

export async function cancelDesktopLogin(): Promise<void> {
  await bridge()?.cancelLogin()
}
