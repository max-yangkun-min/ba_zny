import { app, dialog, shell, BrowserWindow, ipcMain, Menu, nativeImage, Notification, Tray } from "electron"
import { Updates } from "./updates"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DaemonManager, type MachineIdentity } from "./daemon-manager"
import { ExtensionManager } from "./extension-manager"
import { BrowserLogin } from "./browser-login"
import {
  DEFAULT_SERVER_URL,
  loadSettings,
  normalizeServerUrl,
  openExternal,
  saveSettings,
} from "./settings"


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
let updates: Updates | undefined
let updateTimer: ReturnType<typeof setInterval> | undefined
let trayNoticeShown = false
const browserLogin = new BrowserLogin()
const daemonManager = new DaemonManager()
const extensionManager = new ExtensionManager()
const prepareForUninstall = process.argv.includes("--prepare-uninstall")

function preloadPath(): string {
  return join(__dirname, "..", "preload", "index.js")
}

function iconPath(): string {
  return join(__dirname, "..", "renderer", "assets", "icon.png")
}

function rendererPage(name: string): string {
  return join(__dirname, "..", "renderer", name)
}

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

function handleWindowOpen(url: string): Electron.WindowOpenHandlerResponse {
  if (isBladeOrigin(url)) {
    return { action: "allow" }
  }
  openExternal(url)
  return { action: "deny" }
}

/**
 * 所有窗口只接纳产品同源与本地页面，登录与外链交系统浏览器。
 */
function attachNavigationGuards(contents: Electron.WebContents): void {
  const guard = (event: Electron.Event, url: string): void => {
    if (isBladeOrigin(url) || isLocalPage(url)) {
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
    // System controls remain available on login and offline pages.
    frame: true,
    webPreferences: {
      preload: preloadPath(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
    },
  })

  win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) browserLogin.cancel()
  })

  win.on("maximize", () => {
    win.webContents.send("desktop:maximized-changed", true)
  })
  win.on("unmaximize", () => {
    win.webContents.send("desktop:maximized-changed", false)
  })

  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault()
      browserLogin.cancel()
      win.hide()
      if (!trayNoticeShown) {
        trayNoticeShown = true
        notifyWindowHidden()
      }
    }
  })

  win.webContents.on("did-fail-load", (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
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
    height: 560,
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
  browserLogin.cancel()
  await extensionManager.invalidatePreparation()
  await daemonManager.shutdown()
  browserLogin.cancel()
  serverState = { url: normalized, source: "user" }
  saveSettings({ ...loadSettings(), serverUrl: normalized })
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

function createApplicationMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "Blade",
      submenu: [
        { label: "服务器设置", click: () => createSettingsWindow() },
        { label: "返回登录页", click: () => { void mainWindow?.loadURL(new URL("/login?logged_out=1", serverState.url).href) } },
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
  browserLogin.cancel()
  quitting = true
  clearInterval(updateTimer)
  updates?.stop()
  void Promise.allSettled([daemonManager.shutdown(), extensionManager.invalidatePreparation()]).finally(() => {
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

function assertLocalPage(event: Electron.IpcMainInvokeEvent): boolean {
  const frameUrl = event.senderFrame?.url ?? ""
  return event.senderFrame === event.sender.mainFrame && isLocalPage(frameUrl)
}

function assertBladePage(event: Electron.IpcMainInvokeEvent): boolean {
  const frameUrl = event.senderFrame?.url ?? ""
  if (event.senderFrame !== event.sender.mainFrame) {
    return false
  }
  return isBladeOrigin(frameUrl)
}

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

  app.on("before-quit", (event) => {
    if (daemonShutdownComplete) {
      return
    }
    event.preventDefault()
    quit()
  })

  void app.whenReady().then(() => {
    if (prepareForUninstall) {
      quit()
      return
    }
    const loaded = loadSettings()
    serverState = {
      url: loaded.serverUrl,
      source: loaded.serverUrl === DEFAULT_SERVER_URL ? "default" : "user",
    }

    updates = new Updates(app.getVersion(), {
      product: 'ba',
      downloadDir: process.platform === 'win32' && app.isPackaged ? join(app.getPath('userData'), 'updates') : undefined,
      onReady: () => {
        void dialog.showMessageBox({ type: 'info', title: 'Blade 更新已就绪', message: '新版本已下载，可在设置中退出并安装。' })
      },
    })
    updates.configure(loadSettings().autoUpdate !== false)
    ipcMain.handle('desktop:set-auto-update', (event, enabled: boolean) => {
      if (!assertLocalPage(event) || typeof enabled !== 'boolean') throw new Error('无权执行此操作')
      saveSettings({ ...loadSettings(), autoUpdate: enabled })
      updates!.configure(enabled)
      if (enabled) void updates!.check()
    })
    ipcMain.handle('desktop:get-update', event => {
      if (!assertLocalPage(event)) throw new Error('无权执行此操作')
      return updates!.status()
    })
    ipcMain.handle('desktop:check-update', event => {
      if (!assertLocalPage(event)) throw new Error('无权执行此操作')
      void updates!.check(true)
    })
    ipcMain.handle('desktop:install-update', async event => {
      if (!assertLocalPage(event)) throw new Error('无权执行此操作')
      const installer = updates!.install()
      await daemonManager.shutdown()
      const error = await shell.openPath(installer)
      if (error) throw new Error(error)
      quit()
    })
    ipcMain.handle("desktop:start-login", async event => {
      if (!assertBladePage(event) || event.sender !== mainWindow?.webContents || quitting) throw new Error("无权执行此操作")
      const serverUrl = serverState.url
      const contents = event.sender
      await browserLogin.start({
        product: 'ba', serverUrl, open: url => shell.openExternal(url),
        request: async (path, body, signal) => {
          const origin = new URL(serverUrl).origin
          const response = await contents.session.fetch(new URL(path, origin).href, {
            method: 'POST', credentials: 'include', redirect: 'error', signal,
            headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          })
          if (!response.ok) throw new Error('登录未完成，请重试')
          return response.json()
        },
      })
      if (serverState.url === serverUrl && !contents.isDestroyed()) {
        await contents.loadURL(serverUrl)
        showMainWindow()
      }
    })
    ipcMain.handle("desktop:cancel-login", event => {
      if (!assertBladePage(event) || event.sender !== mainWindow?.webContents) throw new Error("无权执行此操作")
      browserLogin.cancel()
    })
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

    ipcMain.handle("desktop:connect-machine", async (event, identity: MachineIdentity) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      await daemonManager.connect(serverState.url, identity)
    })
    ipcMain.handle("desktop:disconnect-machine", async (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      await daemonManager.disconnectForAuthChange()
    })
    ipcMain.handle("desktop:get-machine-status", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return daemonManager.getStatus()
    })

    ipcMain.handle("desktop:prepare-extension", async (event, zipBytes: Uint8Array) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      await extensionManager.prepareFromZip(zipBytes, serverState.url)
    })
    ipcMain.handle("desktop:get-extension-status", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return extensionManager.getStatus()
    })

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
      BrowserWindow.fromWebContents(event.sender)?.close()
    })
    ipcMain.handle("desktop:window-is-maximized", (event) => {
      if (!assertBladePage(event)) {
        throw new Error("无权执行此操作")
      }
      return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false
    })

    app.on("web-contents-created", (_event, contents) => {
      attachNavigationGuards(contents)
    })

    createTray()
    createApplicationMenu()
    void extensionManager.restoreStatus()
    showMainWindow()
    void updates.check()
    updateTimer = setInterval(() => { void updates?.check() }, 6 * 60 * 60 * 1000)

    app.on("activate", () => {
      showMainWindow()
    })
  })
}
