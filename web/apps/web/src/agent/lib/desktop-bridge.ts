/**
 * 桌面客户端（Electron 壳）的本机连接桥接。
 *
 * 只在桌面客户端内、且当前页面是 Blade 顶层页面时，`window.desktop` 才存在。
 * 普通浏览器里这里是惰性的空操作——不引入任何 Electron 依赖。
 *
 * 语义：主进程是进程所有权与当前服务器的唯一持有者。这里只做两件事：
 *  - 身份确认成功后，用服务端刚签发的 daemon key 请求主进程连接本机；
 *  - 退出账号 / 切换身份时，请求主进程断开本机。
 *
 * 「已连接」状态由 Web 侧结合服务端实例在线列表投影（RuntimePanel 已轮询
 * /api/daemon/instances），本模块不自行维护一套在线状态。
 */

import { apiFetch, apiFetchResponse } from "../api/client"

interface DesktopBridgeLike {
  getServer(): Promise<{ url: string; source: "user" | "default" }>
  connectMachine(identity: { userId: string; daemonKey: string }): Promise<void>
  disconnectMachine(): Promise<void>
  getMachineStatus(): Promise<{ state: "idle" | "connecting" | "disconnected" | "failed"; pid: number | null; detail?: string }>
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
  state: "idle" | "connecting" | "disconnected" | "failed"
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

/** 读取主进程当前服务器，仅用于桌面标题栏展示。 */
export async function getDesktopServer(): Promise<{ url: string; source: "user" | "default" } | null> {
  const b = bridge()
  return b ? b.getServer() : null
}

/** 是否运行在桌面客户端内。 */
export function isDesktopClient(): boolean {
  return bridge() !== null
}

/**
 * 身份确认成功后调用：取（或原子创建）daemon key，请求主进程连接本机。
 *
 * 拿 key 必须走 BladeClient 封装（带 token），不能用原生 fetch。这里故意不
 * 缓存 key：身份切换后旧 key 必须作废，每次身份确认都从服务端取。
 */
export async function connectMachineAfterAuth(userId: string, isCurrentIdentity: () => boolean): Promise<void> {
  const b = bridge()
  if (!b || !isCurrentIdentity()) {
    return
  }
  // POST /api/daemon/key/ensure：已有 key 原样返回，没有则补；绝不轮换、绝不踢下线。
  const { key } = await apiFetch<{ key: string | null }>("/api/daemon/key/ensure", {
    method: "POST",
  })
  if (!key || !isCurrentIdentity()) {
    return
  }
  await b.connectMachine({ userId, daemonKey: key })
}

/** 退出账号 / 切换身份时调用：请求主进程断开本机。 */
export async function disconnectMachineForAuth(): Promise<void> {
  const b = bridge()
  if (!b) {
    return
  }
  await b.disconnectMachine()
}

/**
 * 下载插件发布包并交给主进程落盘。
 *
 * 下载走 BladeClient 封装（带 token），主进程不持有用户 token；解压与安全校验
 * 在主进程完成。服务器地址由主进程从自身设置取，这里传的 serverUrl 仅供展示，
 * 主进程会用自己的 serverState.url 覆盖。
 */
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

/** 读取主进程记录的插件准备状态。 */
export async function getExtensionStatus(): Promise<{ state: string; buildId?: string; detail?: string } | null> {
  const b = bridge()
  if (!b) {
    return null
  }
  return b.getExtensionStatus()
}

/** 读取当前账号的真实插件连接状态（而不是把“文件已准备”误报为在线）。 */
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

/** 自绘标题栏：最小化当前窗口。普通浏览器里是空操作。 */
export async function minimizeWindow(): Promise<void> {
  const b = bridge()
  if (b) await b.windowMinimize()
}

/** 自绘标题栏：切换最大化/还原，返回切换后是否最大化。 */
export async function toggleMaximizeWindow(): Promise<boolean> {
  const b = bridge()
  if (!b) return false
  const { maximized } = await b.windowToggleMaximize()
  return maximized
}

/** 自绘标题栏：关闭窗口（桌面客户端里等价于收进托盘）。 */
export async function closeWindow(): Promise<void> {
  const b = bridge()
  if (b) await b.windowClose()
}

/** 自绘标题栏：读取当前是否最大化。 */
export async function isWindowMaximized(): Promise<boolean> {
  const b = bridge()
  if (!b) return false
  return b.windowIsMaximized()
}

/** 自绘标题栏：订阅最大化/还原变化，返回取消订阅函数。 */
export function onWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void {
  const b = bridge()
  if (!b) return () => undefined
  return b.onWindowMaximizedChanged(callback)
}

/**
 * 插件状态三态投影（纯函数，供引导页展示）：
 *  - "文件已准备"：主进程已安全落盘；
 *  - "插件已连接"：服务端 /api/browser/status 报 online；
 *  - "更新已生效"：已准备目录的构建标识与服务端回显的已连接插件标识一致。
 *
 * 没有实际证据不得显示「已生效」——connectedBuildId 缺失时恒为 false。
 */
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
