// 插件列表与配置弹窗的真实浏览器验收：最小 SDK 页面（桌面 + 移动）截图。
//
// 前置：一台跑着本分支的 blade-agent（内置示例插件 demo-login 会声明配置），
// 一个已激活并配置过该插件的会话，以及该用户的 PAT。把 fixtures/plugin-config
// 构建出的两个文件放到该服务的前端静态目录下（例如 /app/web/apps/web/dist），
// 让页面与 API 同源，然后：
//
//   PAT=sk-blade-v3-... SESSION=2026-0910-... BASE=http://127.0.0.1:8120 \
//     node web/e2e-sdk/plugin-config-acceptance.mjs
//
// 截图落在 /tmp/plugin-{1,2,3,4}-*.png，同时打印列表文案、图标是否真的取到、
// 秘密字段的占位提示与移动端横向溢出像素数。
import { chromium } from "@playwright/test"

const token = process.env.PAT
const sessionId = process.env.SESSION
const base = process.env.BASE ?? "http://127.0.0.1:8120"
if (!token || !sessionId) throw new Error("需要 PAT 与 SESSION 环境变量")
const url = `${base}/plugin-e2e.html?token=${token}&session=${sessionId}`

const browser = await chromium.launch()
const failures = []
const desktop = await browser.newContext({ viewport: { width: 720, height: 620 }, deviceScaleFactor: 2 })
const page = await desktop.newPage()
page.on("console", (message) => {
  if (message.type() === "error") failures.push(message.text())
})
page.on("requestfailed", (request) => failures.push(`failed ${request.url()}`))

await page.goto(url, { waitUntil: "load" })
await page.getByRole("button", { name: "会话插件" }).click()
await page.getByText("示例登录").waitFor({ timeout: 15000 })
await page.locator("img").first().waitFor({ timeout: 15000 })
await page.waitForFunction(
  () => [...document.querySelectorAll("img")].every((image) => image.naturalWidth > 0),
  null,
  { timeout: 15000 },
)
const icons = await page.evaluate(() =>
  [...document.querySelectorAll("img")].map((image) => image.naturalWidth),
)
await page.screenshot({ path: "/tmp/plugin-1-list-desktop.png" })
console.log("list panel:", JSON.stringify(await page.innerText("div.absolute")))
// 图标必须是取回来的真图（本地位图 64x64），不是通用占位
console.log("icon natural widths:", JSON.stringify(icons))

await page.getByRole("button", { name: "配置" }).first().click()
await page.getByLabel("访问令牌").waitFor({ timeout: 15000 })
console.log("dialog:", JSON.stringify(await page.innerText("dialog")))
console.log("password placeholder:", await page.getByLabel("密码").getAttribute("placeholder"))
console.log("token placeholder:", await page.getByLabel("访问令牌").getAttribute("placeholder"))
await page.screenshot({ path: "/tmp/plugin-2-dialog-desktop.png" })
// 弹窗内部可滚动：再拍一张滚到底的，覆盖含密钥的列表段落
await page.evaluate(() => {
  const dialog = document.querySelector("dialog")
  if (dialog) dialog.scrollTop = dialog.scrollHeight
})
await page.screenshot({ path: "/tmp/plugin-5-dialog-bottom-desktop.png" })
await page.evaluate(() => {
  const dialog = document.querySelector("dialog")
  if (dialog) dialog.scrollTop = 0
})

const mobile = await browser.newContext({
  viewport: { width: 390, height: 780 },
  deviceScaleFactor: 2,
  isMobile: true,
})
const phone = await mobile.newPage()
await phone.goto(url, { waitUntil: "load" })
await phone.getByRole("button", { name: "会话插件" }).click()
await phone.getByText("示例登录").waitFor({ timeout: 15000 })
await phone.locator("img").first().waitFor({ timeout: 15000 })
await phone.screenshot({ path: "/tmp/plugin-3-list-mobile.png" })
await phone.getByRole("button", { name: "配置" }).first().click()
await phone.getByLabel("访问令牌").waitFor({ timeout: 15000 })
await phone.screenshot({ path: "/tmp/plugin-4-dialog-mobile.png" })
console.log(
  "mobile horizontal overflow px:",
  await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
)
console.log("page errors:", JSON.stringify(failures))

await browser.close()
