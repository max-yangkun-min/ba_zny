import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { type Browser, expect, request, test as setup } from "@playwright/test"
import {
  baseUrl,
  loginUrl,
  password,
  sampleAccount,
  samplePassword,
  sampleStatePath,
  storageStateInput,
  storageStatePath,
  username,
} from "../lib/env"

/**
 * 登录一次，把登录态存成 storageState，供其余用例复用。
 *
 * 内置 Web 用 HttpOnly cookie（blade_token / blade_refresh_token）鉴权，不读 bearer token。
 * blade-oauth 只接受已注册的回调地址，所以本地 preview（localhost）没法直接走 OAuth：
 * 在 BASELINE_LOGIN_URL 上走完真实登录，再把 cookie 改挂到 BASELINE_BASE_URL 的域名下。
 * preview 通过 vite proxy 把 /api 转发到同一个后端，cookie 原样带过去即可生效。
 * cookie 不区分端口，所以只需改域名。
 */
/** 用账号密码走一遍真实登录，把 cookie 改挂到被测前端的域名下，存成 storageState。 */
async function loginAndSave(browser: Browser, user: string, pass: string, statePath: string) {
  await mkdir(dirname(statePath), { recursive: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(`${loginUrl}/chat`)
  // 未登录时 SPA 会跳到 blade-oauth 的登录页。登录页在浏览器里先加密密码再提交，
  // 加密脚本没就绪就提交会被拒（「登录信息未加密，请刷新页面后重试」），所以等页面加载完再填，
  // 被拒时按提示刷新重试，最多三次。
  const loginOrigin = new URL(loginUrl).origin
  for (let attempt = 1; ; attempt += 1) {
    const passwordInput = page.locator("input[type=password]")
    await passwordInput.waitFor({ timeout: 30_000 })
    await page.waitForLoadState("networkidle")
    await page.locator("input[type=text], input[name=username]").first().fill(user)
    await passwordInput.fill(pass)
    await passwordInput.press("Enter")
    const rejected = page.getByText("登录信息未加密")
    // 两个等待谁先到都行，输的那个超时后被吞掉，不留未处理的拒绝
    await Promise.race([
      page.waitForURL((url) => url.origin === loginOrigin, { timeout: 30_000 }).catch(() => undefined),
      rejected.waitFor({ timeout: 30_000 }).catch(() => undefined),
    ])
    if (new URL(page.url()).origin === loginOrigin) break
    if (attempt >= 3 || !(await rejected.isVisible())) {
      throw new Error(`登录没有回到 ${loginOrigin}（第 ${attempt} 次尝试），当前页面 ${page.url()}`)
    }
    await page.reload()
  }
  const me = await context.request.get(`${loginUrl}/api/auth/me`)
  expect(me.status(), "登录后 /api/auth/me 应返回 200").toBe(200)

  const targetHost = new URL(baseUrl).hostname
  const cookies = (await context.cookies(loginUrl)).map((cookie) => ({
    ...cookie,
    domain: targetHost,
    // 本地 preview 是 http，secure cookie 会被浏览器丢掉
    secure: new URL(baseUrl).protocol === "https:" ? cookie.secure : false,
  }))
  await writeFile(statePath, JSON.stringify({ cookies, origins: [] }, null, 2))
  await context.close()
}

async function expectLoggedIn(statePath: string) {
  const api = await request.newContext({ storageState: statePath })
  const me = await api.get(`${baseUrl}/api/auth/me`)
  expect(me.status(), `${baseUrl}/api/auth/me 应返回 200（检查 preview 的后端代理）`).toBe(200)
  await api.dispose()
}

setup("登录并保存登录态", async ({ browser }) => {
  if (storageStateInput) {
    await mkdir(dirname(storageStatePath), { recursive: true })
    await copyFile(storageStateInput, storageStatePath)
  } else {
    if (!username || !password) {
      throw new Error("需要 BASELINE_USERNAME / BASELINE_PASSWORD，或用 BASELINE_STORAGE_STATE 提供已有登录态")
    }
    await loginAndSave(browser, username, password, storageStatePath)
  }
  await expectLoggedIn(storageStatePath)
})

/** 录会话样本用的合成账号（S4 用它）。没配置时跳过，S4 会在写样本前明确失败。 */
setup("登录合成账号", async ({ browser }) => {
  if (!sampleAccount || !samplePassword) {
    setup.skip(true, "没有配置 BASELINE_SAMPLE_ACCOUNT / BASELINE_SAMPLE_PASSWORD")
    return
  }
  await loginAndSave(browser, sampleAccount, samplePassword, sampleStatePath)
  await expectLoggedIn(sampleStatePath)
})
