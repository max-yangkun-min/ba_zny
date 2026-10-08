import { contextBridge, ipcRenderer } from "electron"

/**
 * 能力桥。主进程按 sender frame 的 origin 校验每条 IPC：
 *
 *  - 本地 file:// 页面（设置/离线页）：服务器地址读写、重试、打开设置。
 *  - 当前 Blade 服务器顶层页面：连接/断开本机、读取本机连接状态。
 *  - OAuth 外部页 / iframe / 普通外链：一律被主进程拒绝。
 *
 * 这个 preload 同时挂在本地页面与远端 Web 上，但远端内容拿不到 Node 能力，
 * 只能通过这里暴露的窄接口与主进程通信。
 */

export interface SetServerResult {
  ok: boolean
  url: string | null
  reason?: string
}

export interface MachineIdentity {
  userId: string
  daemonKey: string
}

export interface MachineStatus {
  state: "idle" | "connecting" | "disconnected" | "failed"
  pid: number | null
  detail?: string
}

export interface ExtensionStatus {
  state: "prepared" | "updating" | "idle" | "failed"
  buildId?: string
  detail?: string
}

export interface DesktopBridge {
  // —— 本地页面 ——
  getServer(): Promise<{ url: string; source: "user" | "default" }>
  setServer(url: string): Promise<SetServerResult>
  retryLoad(): Promise<void>
  openSettings(): Promise<void>
  openExtensionFolder(): Promise<void>
  getExtensionFolder(): Promise<string>
  copyExtensionFolder(): Promise<void>
  openExtensionBrowser(browser: "chrome" | "edge"): Promise<void>
  // —— Blade 顶层页面 ——
  connectMachine(identity: MachineIdentity): Promise<void>
  disconnectMachine(): Promise<void>
  getMachineStatus(): Promise<MachineStatus>
  // —— 插件包（Blade 顶层页面下载、主进程落盘）——
  prepareExtension(zipBytes: Uint8Array): Promise<void>
  getExtensionStatus(): Promise<ExtensionStatus>
  // —— 自绘标题栏窗口控制（仅 Blade 顶层页面）——
  windowMinimize(): Promise<void>
  windowToggleMaximize(): Promise<{ maximized: boolean }>
  windowClose(): Promise<void>
  windowIsMaximized(): Promise<boolean>
  onWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void
}

const bridge: DesktopBridge = {
  getServer: () => ipcRenderer.invoke("desktop:get-server"),
  setServer: (url: string) => ipcRenderer.invoke("desktop:set-server", url),
  retryLoad: () => ipcRenderer.invoke("desktop:retry-load"),
  openSettings: () => ipcRenderer.invoke("desktop:open-settings"),
  openExtensionFolder: () => ipcRenderer.invoke("desktop:open-extension-folder"),
  getExtensionFolder: () => ipcRenderer.invoke("desktop:get-extension-folder"),
  copyExtensionFolder: () => ipcRenderer.invoke("desktop:copy-extension-folder"),
  openExtensionBrowser: (browser: "chrome" | "edge") => ipcRenderer.invoke("desktop:open-extension-browser", browser),
  connectMachine: (identity: MachineIdentity) => ipcRenderer.invoke("desktop:connect-machine", identity),
  disconnectMachine: () => ipcRenderer.invoke("desktop:disconnect-machine"),
  getMachineStatus: () => ipcRenderer.invoke("desktop:get-machine-status"),
  prepareExtension: (zipBytes: Uint8Array) => ipcRenderer.invoke("desktop:prepare-extension", zipBytes),
  getExtensionStatus: () => ipcRenderer.invoke("desktop:get-extension-status"),
  windowMinimize: () => ipcRenderer.invoke("desktop:window-minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("desktop:window-toggle-maximize"),
  windowClose: () => ipcRenderer.invoke("desktop:window-close"),
  windowIsMaximized: () => ipcRenderer.invoke("desktop:window-is-maximized"),
  onWindowMaximizedChanged: (callback: (maximized: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => callback(maximized)
    ipcRenderer.on("desktop:maximized-changed", listener)
    return () => ipcRenderer.removeListener("desktop:maximized-changed", listener)
  },
}

contextBridge.exposeInMainWorld("desktop", bridge)
