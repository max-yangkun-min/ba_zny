const assert = require("node:assert/strict")
const { mkdtempSync, writeFileSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const http = require("node:http")
const electron = require("electron")
const { app, Menu } = electron
const NativeWindow = electron.BrowserWindow
const options = []
const wrappedElectron = Object.create(electron)
let externalOpened
const external = new Promise(resolve => { externalOpened = resolve })
Object.defineProperty(wrappedElectron, "shell", { value: { ...electron.shell, openExternal: async url => { externalOpened(url) } } })
Object.defineProperty(wrappedElectron, "BrowserWindow", { value: new Proxy(NativeWindow, {
  construct(target, args) { options.push(args[0]); return Reflect.construct(target, args) },
}) })
const Module = require("node:module")
const load = Module._load
Module._load = function (request, ...args) {
  return request === "electron" ? wrappedElectron : load.call(this, request, ...args)
}
const profile = mkdtempSync(join(tmpdir(), "blade-native-window-"))
app.setPath("userData", profile)
const loaded = win => new Promise(resolve => win.webContents.once("did-finish-load", resolve))
const page = http.createServer((_req, res) => res.end("<h1>Blade login fixture</h1>"))
const auth = http.createServer((_req, res) => res.end("<h1>OAuth fixture</h1>"))
async function main() {
  await new Promise(resolve => page.listen(0, "127.0.0.1", resolve))
  await new Promise(resolve => auth.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${page.address().port}`
  writeFileSync(join(profile, "settings.json"), JSON.stringify({ serverUrl: origin }))
  require(join(__dirname, "..", "dist", "main", "index.js"))
  await app.whenReady()
  const win = NativeWindow.getAllWindows()[0]
  if (win.webContents.getURL() !== `${origin}/` || win.webContents.isLoading()) await loaded(win)
  assert.equal(options[0].frame, true)
  assert.equal(await win.webContents.executeJavaScript("window.desktop.nativeFrame"), true)
  const authorize = new URL(`http://127.0.0.1:${auth.address().port}/oauth/authorize`)
  authorize.searchParams.set("client_id", "fixture")
  authorize.searchParams.set("redirect_uri", `${origin}/api/auth/oauth/casdoor/callback`)
  await win.webContents.executeJavaScript(`location.href = ${JSON.stringify(authorize.href)}`)
  assert.equal(await external, authorize.href)
  assert.equal(win.webContents.getURL(), `${origin}/`)
  assert.ok(win.isClosable() && win.isMinimizable() && win.isMaximizable())
  assert.equal(await win.webContents.executeJavaScript("window.desktop.getServer().then(() => true, () => false)"), true)
  const back = Menu.getApplicationMenu().items.find(item => item.label === "Blade").submenu.items.find(item => item.label === "返回登录页")
  const ready = loaded(win)
  back.click()
  await ready
  assert.equal(win.webContents.getURL(), `${origin}/login?logged_out=1`)
  console.log("native-frame, system-browser navigation and login return verified")
  page.close(); auth.close(); app.quit()
}
main().catch(error => { console.error(error); app.exit(2) })
setTimeout(() => { console.error("window smoke deadline exceeded"); app.exit(3) }, 20000).unref()
