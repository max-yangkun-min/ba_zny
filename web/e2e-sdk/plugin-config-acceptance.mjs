// Real SDK and signed-in Web acceptance against an isolated server with demo-login configured.
// BASE=... SESSION=... STORAGE_STATE=/tmp/browser-state.json BROWSER_CHANNEL=chrome node ...
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { chromium } from "@playwright/test"

const sessionId = process.env.SESSION
const base = process.env.BASE ?? "http://127.0.0.1:8120"
const storageState = process.env.STORAGE_STATE
const state = storageState ? JSON.parse(await readFile(storageState, "utf8")) : undefined
const token = process.env.PAT ?? state?.cookies.find((cookie) => cookie.name === "blade_token")?.value
assert(token && sessionId && storageState, "需要 SESSION、STORAGE_STATE（已登录 Web），可另传 PAT")
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL })
try {
  for (const surface of ["sdk", "web"]) {
    for (const [size, viewport] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 780 }]]) {
      const context = await browser.newContext({ storageState, viewport })
      const page = await context.newPage()
      const errors = []
      const mutations = []
      await page.addInitScript(() => {
        window.pluginConfigCspViolations = []
        document.addEventListener("securitypolicyviolation", (event) => { window.pluginConfigCspViolations.push({ directive: event.violatedDirective, blocked: event.blockedURI, source: event.sourceFile, line: event.lineNumber }) })
      })
      page.on("pageerror", (error) => errors.push(error.message))
      page.on("request", (request) => {
        if (["POST", "PUT", "DELETE"].includes(request.method()) && request.url().includes("/plugins/")) mutations.push(request)
      })
      await context.route("**/*", async (route) => {
        if (new URL(route.request().url()).origin !== new URL(base).origin) return route.abort()
        if (surface === "sdk" && route.request().resourceType() === "document") {
          const response = await route.fetch()
          return route.fulfill({ response, headers: { ...response.headers(), "Content-Security-Policy": "script-src 'self'; object-src 'none'" } })
        }
        return route.continue()
      })
      const url = surface === "sdk"
        ? `${base}/plugin-e2e.html?session=${encodeURIComponent(sessionId)}#token=${encodeURIComponent(token)}`
        : `${base}/chat/${sessionId}`
      await page.goto(url)
      if (surface === "web") {
        const later = page.getByRole("button", { name: "稍后再说" })
        if (await later.isVisible()) { await later.click(); await later.waitFor({ state: "hidden" }) }
        await page.getByRole("button", { name: "添加内容", exact: true }).click()
      }
      await page.getByRole("button", { name: "会话插件", exact: true }).click()
      await page.getByText("示例登录", { exact: true }).waitFor()
      await page.waitForFunction(() => [...document.querySelectorAll('[data-plugin-icon="image"] img')].some((image) => image.naturalWidth > 0))
      await page.screenshot({ path: `/tmp/plugin-${surface}-${size}-list.png` })
      // Existing SDK dependencies probe CSP support during module loading. Measure the form's delta.
      const initialCspViolations = await page.evaluate(() => window.pluginConfigCspViolations.length)
      await page.getByRole("button", { name: "配置", exact: true }).first().click()
      const dialog = page.getByRole("dialog", { name: "示例登录 配置" })
      await dialog.getByRole("button", { name: "保存", exact: true }).waitFor()
      const secret = dialog.locator('input[type="password"]').first()
      assert.equal(await secret.inputValue(), "")
      assert.match(await secret.getAttribute("placeholder"), /已填写/)
      const geometry = await dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const ids = [...element.querySelectorAll("[id]")].map((node) => node.id)
        return { left: rect.left, right: rect.right, width: innerWidth, overflow: element.scrollWidth - element.clientWidth, duplicateIds: ids.length - new Set(ids).size, modal: element.matches(":modal") }
      })
      assert(geometry.modal && geometry.left >= 0 && geometry.right <= geometry.width && geometry.overflow <= 1 && geometry.duplicateIds === 0, JSON.stringify(geometry))
      await page.screenshot({ path: `/tmp/plugin-${surface}-${size}-dialog.png` })
      await secret.fill("cancelled-test-secret")
      const beforeCancel = mutations.length
      await dialog.getByRole("button", { name: "取消", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.equal(mutations.length, beforeCancel)
      await page.getByRole("button", { name: "配置", exact: true }).first().click()
      await dialog.getByRole("button", { name: "保存", exact: true }).waitFor()
      assert.equal(await dialog.locator('input[type="password"]').first().inputValue(), "")
      const beforeSave = mutations.length
      const responsePromise = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/plugins/demo-login/config"))
      await dialog.getByRole("button", { name: "保存", exact: true }).click()
      const response = await responsePromise
      assert.equal(response.status(), 200)
      const body = response.request().postDataJSON()
      assert(!JSON.stringify(body).includes("blade-retained-") && !JSON.stringify(body).includes("cancelled-test-secret"))
      await page.getByText("配置已保存", { exact: true }).waitFor()
      assert.equal(mutations.slice(beforeSave).filter((request) => request.url().includes(":activation")).length, 0)
      assert.deepEqual(errors, [])
      assert.equal(await page.evaluate(() => window.pluginConfigCspViolations.length), initialCspViolations)
      console.log(JSON.stringify({ surface, size, geometry, saveStatus: response.status(), cancelledWithoutWrite: true, editWithoutActivation: true, externalRequestsBlocked: true, formCspViolations: 0 }))
      await context.close()
    }
  }
} finally { await browser.close() }
