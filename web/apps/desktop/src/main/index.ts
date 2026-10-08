import { app, BrowserWindow, ipcMain, Menu, nativeImage, Notification, Tray } from "electron"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DaemonManager, type MachineIdentity } from "./daemon-manager"
import { ExtensionManager } from "./extension-manager"
import { OAuthNavigation } from "./oauth-navigation"
import {
  DEFAULT_SERVER_URL,
  loadSettings,
  normalizeServerUrl,
  openExternal,
  saveSettings,
} from "./settings"

/**
 * 桌面主进程：窗口、托盘、单实例、本地设置、导航守卫与本机 daemon 托管。
 *
 * 壳加载的是所选服务器的远程 Web；本地设置页与离线页是壳自己的 file:// 页面。
 * 主进程是进程所有权、当前服务器和用户主动断开状态的唯一持有者；Web 的在线
 * 展示是投影，不自行再启动进程。
 */

interface ServerState {
  url: string
  source: "user" | "default"
}

let mainWindow: BrowserWindow | null = null
let settingsWindow: BrowserWindow | null = null
let tray: Tray | null = null
let serverState: ServerState = { url: loadSettings().serverUrl, source: "default" }
let quitting = false
let daemonShutdownComplete = false
let trayNoticeShown = false
// OAuth must stay in the Electron window so the callback returns to the
// authenticated Web session.  Keep this allow-list narrow: an origin is
// admitted only after a valid authorize URL points back to the selected Blade
// server.  Ordinary external links still open in the system browser.
const oauthNavigation = new OAuthNavigation()
const daemonManager = new DaemonManager()
const extensionManager = new ExtensionManager()
const prepareForUninstall = process.argv.includes("--prepare-uninstall")

function preloadPath(): string {
  return join(__dirname, "..", "preload", "index.js")
}

function iconPath(): string {
  // 托盘/窗口图标必须来自随包目录：打包只收 dist/**（icon 经 copy-renderer 放进
  // dist/renderer/assets/），源码目录 assets/ 不会进安装包。托盘图标拿不到时退回
  // nativeImage.createEmpty() 只影响图标显示，不该让应用起不来。
  return join(__dirname, "..", "renderer", "assets", "icon.png")
}

function rendererPage(name: string): string {
  // 本地页面编译后被 copy-renderer 放进 dist/renderer/，而打包只收 dist/**：
  // 这里必须指向 dist/renderer，而不是源码目录 renderer/——否则安装后的客户端
  // 打开设置页/离线页会 404。
  return join(__dirname, "..", "renderer", name)
}

/** 判断一个 URL 是否属于当前 Blade 服务器的同源内容。 */
function isBladeOrigin(url: string): boolean {
  try {
    return new URL(url).origin === new URL(serverState.url).origin
  } catch {
    return false
  }
}

function isLocalPage(url: string): boolean {
  return ["settings.html", "offline.html"].some((name) => url === pathToFileURL(rendererPage(name)).href)
}

function isAllowedOAuthUrl(url: string): boolean {
  return oauthNavigation.allows(url, serverState.url)
}

function handleWindowOpen(url: string): Electron.WindowOpenHandlerResponse {
  if (isBladeOrigin(url) || isAllowedOAuthUrl(url)) {
    return { action: "allow" }
  }
  openExternal(url)
  return { action: "deny" }
}

/**
 * 给每个 webContents 挂导航守卫：Blade 同源 / 本地页面放行，其余交系统浏览器。
 * 用 web-contents-created 而非只挂在主窗口，是让 window.open 出来的同源子窗口
 * 也吃到同一套规则——子窗口继承 preload 但不会自动继承这些事件监听。
 */
function attachNavigationGuards(contents: Electron.WebContents): void {
  const guard = (event: Electron.Event, url: string): void => {
    if (isBladeOrigin(url) || isLocalPage(url) || isAllowedOAuthUrl(url)) {
      return
    }
    event.preventDefault()
    openExternal(url)
  }
  contents.on("will-navigate", guard)
  contents.on("will-redirect", guard)

  contents.setWindowOpenHandler(({ url }) => {
    return handleWindowOpen(url)
  })
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: iconPath(),
    // 自绘标题栏：窗口控制按钮和拖拽区由远端 Web 的标题栏 overlay 提供（见
    // apps/web 的 DesktopTitleBar），这里只去掉系统边框并保留最小化/最大化/关闭
    // 的 IPC 通道。设置/离线窗口是 file:// 本地页、不可缩放，仍用系统标题栏。
    frame: false,
    webPreferences: {
      preload: preloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
    },
  })

  // 最大化/还原状态推给 renderer，供标题栏按钮切换图标。
  win.on("maximize", () => {
    win.webContents.send("desktop:maximized-changed", true)
  })
  win.on("unmaximize", () => {
    win.webContents.send("desktop:maximized-changed", false)
  })

  // 关闭窗口收进托盘，不退出应用（完整退出走托盘菜单）。
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault()
      win.hide()
      if (!trayNoticeShown) {
        trayNoticeShown = true
        notifyWindowHidden()
      }
    }
  })

  // 远程页面加载失败：展示本地离线页（重试 / 改地址），不空白。
  win.webContents.on("did-fail-load", (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    // ERR_ABORTED(-3) 是正常导航中断，不误判为失败。
    if (!isMainFrame || errorCode === -3) {
      return
    }
    if (isLocalPage(validatedURL)) {
      return
    }
    void win.loadFile(rendererPage("offline.html"))
  })

  return win
}

function loadMainWindow(): void {
  if (!mainWindow) {
    return
  }
  // 服务器前端采用 hash 文件名，但 Electron 可能保留旧的 HTML/JS 缓存。
  // 只清页面缓存，不清 Cookie、LocalStorage 或服务器设置，避免升级后继续显示旧引导。
  void mainWindow.webContents.session.clearCache().catch(() => undefined).finally(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(serverState.url)
    }
  })
}

function createSettingsWindow(): BrowserWindow {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show()
    settingsWindow.focus()
    return settingsWindow
  }
  const win = new BrowserWindow({
    width: 520,
    height: 360,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: "Blade 设置",
    icon: iconPath(),
    webPreferences: {
      preload: preloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  void win.loadFile(rendererPage("settings.html"))
  win.on("closed", () => {
    settingsWindow = null
  })
  settingsWindow = win
  return win
}

async function applyServer(next: string): Promise<{ ok: boolean; url: string | null; reason?: string }> {
  const normalized = normalizeServerUrl(next)
  if (!normalized) {
    return { ok: false, url: null, reason: "请输入有效的 http 或 https 服务地址" }
  }
  // 切换服务器：先停当前客户端管理的本机连接，再加载新服务器并确认身份。
  // 必须等旧 daemon 真正回收完再装载新页面，否则旧进程可能在新身份 connect 之后
  // 才退出，撞上「同一时刻两个 daemon」或把新连接的状态覆盖掉。
  await extensionManager.invalidatePreparation()
  await daemonManager.shutdown()
  serverState = { url: normalized, source: "user" }
  saveSettings({ serverUrl: normalized })
  loadMainWindow()
  return { ok: true, url: normalized }
}

function createTray(): void {
  const image = nativeImage.createFromPath(iconPath())
  const resized = image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 })
  tray = new Tray(resized)
  tray.setToolTip("Blade 桌面客户端")
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开", click: () => showMainWindow() },
      { label: "设置", click: () => createSettingsWindow() },
      { type: "separator" },
      {
        label: "断开本机",
        click: () => {
          void daemonManager.disconnectManually()
        },
      },
      {
        label: "重新连接本机",
        click: () => {
          void daemonManager.reconnect()
        },
      },
      { type: "separator" },
      { label: "退出", click: () => quit() },
    ]),
  )
  tray.on("click", () => showMainWindow())
}

/** 主窗口也提供可见的设置入口；不能要求用户先发现托盘图标。 */
function createApplicationMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "Blade",
      submenu: [
        { label: "服务器设置", click: () => createSettingsWindow() },
        { type: "separator" },
        { label: "退出", click: () => quit() },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "close", label: "关闭窗口" },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function showMainWindow(): void {
  if (!mainWindow) {
    mainWindow = createMainWindow()
    loadMainWindow()
  } else {
    mainWindow.show()
    mainWindow.focus()
  }
}

function quit(): void {
  if (quitting) {
    return
  }
  quitting = true
  // 完整退出：停止并回收客户端拥有的 daemon，不留仍能接受任务的孤儿进程。
  void daemonManager.shutdown().finally(() => {
    daemonShutdownComplete = true
    app.quit()
  })
}

function notifyWindowHidden(): void {
  const title = "Blade 仍在后台运行"
  const body = "窗口已收进系统托盘；可从托盘重新打开或退出客户端。"
  if (Notification.isSupported()) {
    new Notification({ title, body }).show()
    return
  }
  if (process.platform === "win32" && tray) {
    tray.displayBalloon({ title, content: body, icon: iconPath() })
  }
}

/** IPC 守卫：只有随包设置/离线页的顶层 frame 能调设置类接口。 */
function assertLocalPage(event: Electron.IpcMainInvokeEvent): boolean {
  const frameUrl = event.senderFrame?.url ?? ""
  return event.senderFrame === event.sender.mainFrame && isLocalPage(frameUrl)
}

/** IPC 守卫：只有当前 Blade 服务器的顶层页面能调本机连接接口。 */
function assertBladePage(event: Electron.IpcMainInvokeEvent): boolean {
  const frameUrl = event.senderFrame?.url ?? ""
  // 顶层 frame 的 URL 应等于当前服务器地址（或它的子页面）。子 frame / iframe
  // 一律拒绝；外部 OAuth 页与普通外链的 origin 不等于 serverState.url 也拒绝。
  if (event.senderFrame !== event.sender.mainFrame) {
    return false
  }
  return isBladeOrigin(frameUrl)
}

/** 单实例：再次启动唤起已有窗口，不重复建窗。 */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on("second-instance", (_event, commandLine) => {
    if (commandLine.includes("--prepare-uninstall")) {
      quit()
      return
    }
    showMainWindow()
  })

  // 覆盖系统关机、任务栏退出等绕过自定义菜单的正常退出路径。第一次
  // before-quit 会被拦截，等 daemon 真正结束后再次调用 app.quit 放行。
  app.on("before-quit", (event) => {
    if (daemonShutdownComplete) {
      return
    }
    event.preventDefault()
    quit()
  })

  void app.whenReady().then(() => {
    if (prepareForUninstall) {
      // NSIS 卸载器只会请求当前客户端退出，不按进程名杀进程；正常启动
      // 时仍走完整的窗口/托盘初始化流程。
      quit()
      return
    }
    const loaded = loadSettings()
    serverState = {
      url: loaded.serverUrl,
      source: loaded.serverUrl === DEFAULT_SERVER_URL ? "default" : "user",
    }

    ipcMain.handle("desktop:get-server", (event) => {
      if (!assertLocalPage(event) && !assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return serverState
    })
    ipcMain.handle("desktop:set-server", (event, url: string) => {
      if (!assertLocalPage(event)) {
        throw new Error("无权执行此操作")
      }
      return applyServer(url)
    })
    ipcMain.handle("desktop:retry-load", (event) => {
      if (!assertLocalPage(event)) {
        throw new Error("无权执行此操作")
      }
      loadMainWindow()
    })
    ipcMain.handle("desktop:open-settings", (event) => {
      if (!assertLocalPage(event)) {
        throw new Error("无权执行此操作")
      }
      createSettingsWindow()
    })
    ipcMain.handle("desktop:open-extension-folder", (event) => {
      if (!assertLocalPage(event) && !assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return extensionManager.openFolder()
    })
    ipcMain.handle("desktop:get-extension-folder", (event) => {
      if (!assertLocalPage(event) && !assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return extensionManager.getFolder()
    })
    ipcMain.handle("desktop:copy-extension-folder", (event) => {
      if (!assertLocalPage(event) && !assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      extensionManager.copyFolder()
    })
    ipcMain.handle("desktop:open-extension-browser", (event, browser: "chrome" | "edge") => {
      if (!assertLocalPage(event) && !assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      if (browser !== "chrome" && browser !== "edge") {
        throw new Error("暂不支持该浏览器")
      }
      return extensionManager.openBrowser(browser)
    })

    // —— 本机连接（仅当前 Blade 顶层页面）——
    ipcMain.handle("desktop:connect-machine", async (event, identity: MachineIdentity) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      // server origin 来自主进程设置，不信任网页传来的任意地址。
      await daemonManager.connect(serverState.url, identity)
    })
    ipcMain.handle("desktop:disconnect-machine", async (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      // Web 侧的 disconnect 只来自退出账号/凭据失效这类身份变化：断开但不置「主动
      // 断开」——否则下次登录的自动连接会被上次退出的残留标记挡掉。主动断开走托盘。
      await daemonManager.disconnectForAuthChange()
    })
    ipcMain.handle("desktop:get-machine-status", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return daemonManager.getStatus()
    })

    // —— 插件包（Blade 顶层页面下载后交主进程落盘）——
    ipcMain.handle("desktop:prepare-extension", async (event, zipBytes: Uint8Array) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      // serverUrl 从主进程状态取，不信任网页传来的任意地址。
      await extensionManager.prepareFromZip(zipBytes, serverState.url)
    })
    ipcMain.handle("desktop:get-extension-status", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return extensionManager.getStatus()
    })

    // —— 自绘标题栏窗口控制（仅当前 Blade 顶层页面；本地 file:// 页面不开放）——
    ipcMain.handle("desktop:window-minimize", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      mainWindow?.minimize()
    })
    ipcMain.handle("desktop:window-toggle-maximize", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) {
        return { maximized: false }
      }
      if (win.isMaximized()) {
        win.unmaximize()
      } else {
        win.maximize()
      }
      return { maximized: win.isMaximized() }
    })
    ipcMain.handle("desktop:window-close", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      // 走主窗口的 close handler：quitting=false 时收进托盘，与系统标题栏 X 行为一致。
      BrowserWindow.fromWebContents(event.sender)?.close()
    })
    ipcMain.handle("desktop:window-is-maximized", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false
    })

    // 覆盖 window.open 出来的同源子窗口：它们不经过 createMainWindow。
    app.on("web-contents-created", (_event, contents) => {
      attachNavigationGuards(contents)
    })

    createTray()
    createApplicationMenu()
    void extensionManager.restoreStatus()
    showMainWindow()

    app.on("activate", () => {
      showMainWindow()
    })
  })
}
