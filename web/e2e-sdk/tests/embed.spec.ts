import { expect, test, type Page } from "@playwright/test"
import { cp, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error 纯 JS 模块
import { startMockServer } from "../mock-server.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, "..", "fixtures")
const embedArtifact = join(here, "..", "..", "apps", "web", "public", "sdk", "blade-agent.js")
const styleArtifact = join(here, "..", "..", "packages", "agent-react", "src", "style.full.css")

const BACKEND_PORT = 8631
const PAGE_PORT = 8632
const backendOrigin = `http://localhost:${BACKEND_PORT}`
const pageOrigin = `http://localhost:${PAGE_PORT}`

let backend: { close: () => Promise<unknown> }
let pageServer: { close: () => Promise<unknown> }

test.beforeAll(async () => {
  await mkdir(join(fixtures, "sdk"), { recursive: true })
  await cp(embedArtifact, join(fixtures, "sdk", "blade-agent.js"))
  await cp(styleArtifact, join(fixtures, "sdk", "style.full.css"))
  await mkdir(join(fixtures, "vendor"), { recursive: true })
  const vueDist = dirname(fileURLToPath(import.meta.resolve("vue/package.json")))
  await cp(
    join(vueDist, "dist", "vue.esm-browser.prod.js"),
    join(fixtures, "vendor", "vue.esm-browser.prod.js"),
  )

  backend = await startMockServer({ port: BACKEND_PORT, staticDir: fixtures })
  pageServer = await startMockServer({ port: PAGE_PORT, staticDir: fixtures })
})

test.afterAll(async () => {
  await backend?.close()
  await pageServer?.close()
})

async function seedToken(page: Page, baseUrl: string) {
  await page.addInitScript(
    ([key]) => localStorage.setItem(key, "mock-pat-token"),
    [`blade-sdk-token:${baseUrl}`],
  )
}

async function waitChatReady(page: Page) {
  await page.waitForFunction(() => (window as never as { __chatReady?: string }).__chatReady, null, {
    timeout: 15_000,
  })
}

function chatLocator(page: Page) {
  return page.locator("blade-chat").first()
}

test("同源：加载 IIFE、自动建会话、发送并收到流式回复", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  await input.fill("你好")
  await input.press("Enter")
  await expect(chat.getByText("echo: 你好")).toBeVisible({ timeout: 10_000 })
})

test("主脚本地址错误：未知元素显示明确失败提示", async ({ page }) => {
  await page.goto(`${backendOrigin}/fallback-error.html`)
  await expect(page.locator("blade-chat")).toHaveAttribute(
    "data-blade-chat-error",
    "聊天组件加载失败，请检查网络、跨域设置和 SDK 地址",
  )
})

test("主脚本未注册元素：定义超时显示明确提示", async ({ page }) => {
  await page.goto(`${backendOrigin}/fallback-timeout.html`)
  await expect(page.locator("blade-chat")).toHaveAttribute(
    "data-blade-chat-error",
    "聊天组件加载超时，请检查网络和 SDK 地址",
  )
})

test("跨域：页面与后端不同 origin，REST + Socket 全链路可用", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${pageOrigin}/static.html?backend=${encodeURIComponent(backendOrigin)}`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  await input.fill("跨域消息")
  await input.press("Enter")
  await expect(chat.getByText("echo: 跨域消息")).toBeVisible({ timeout: 10_000 })
})

test("登录弹窗：未登录先见登录引导，授权后自动接通", async ({ page, context }) => {
  await page.goto(`${backendOrigin}/static.html`)
  const chat = chatLocator(page)
  const loginButton = chat.getByRole("button").first()
  await expect(loginButton).toBeVisible({ timeout: 10_000 })

  const popupPromise = context.waitForEvent("page")
  await loginButton.click()
  await popupPromise
  await waitChatReady(page)
  await expect(chat.locator("textarea")).toBeVisible({ timeout: 10_000 })
})

test("多实例：两个 <blade-chat> 各自独立会话", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  const secondId = await page.evaluate(async () => {
    const w = window as never as {
      addChat: () => Element
      BladeAgent: { getChat: (el: Element) => Promise<{ sessionId: string }> }
    }
    const el = w.addChat()
    const chat = await w.BladeAgent.getChat(el)
    return chat.sessionId
  })
  const firstId = await page.evaluate(
    () => (window as never as { __chatReady?: string }).__chatReady,
  )
  expect(secondId).toBeTruthy()
  expect(secondId).not.toBe(firstId)
  await expect(page.locator("blade-chat")).toHaveCount(2)
})

test("卸载与重挂载：资源释放、attribute 更新生效", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)
  const firstId = await page.evaluate(
    () => (window as never as { __chatReady?: string }).__chatReady,
  )

  const reattachedId = await page.evaluate(async (sessionId) => {
    const w = window as never as {
      firstChat: Element
      addChat: (id?: string) => Element
      BladeAgent: { getChat: (el: Element) => Promise<{ sessionId: string }> }
    }
    w.firstChat.remove()
    const el = w.addChat(sessionId ?? undefined)
    const chat = await w.BladeAgent.getChat(el)
    return chat.sessionId
  }, firstId)
  expect(reattachedId).toBe(firstId)
})

test("页面协作：onCommand 收到智能体指令（含缓冲补投语义）", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  await input.fill("trigger bridge")
  await input.press("Enter")
  await page.waitForFunction(
    () => (window as never as { __commands: unknown[] }).__commands.length > 0,
    null,
    { timeout: 10_000 },
  )
  const commands = await page.evaluate(
    () => (window as never as { __commands: unknown[] }).__commands,
  )
  expect(commands[0]).toMatchObject({ lng: 116.4, lat: 39.9 })
})

test("XSS：消息中的注入脚本不执行", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>'
  await input.fill(payload)
  await input.press("Enter")
  await expect(chat.getByText("echo:")).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(300)
  const xss = await page.evaluate(() => (window as never as { __xss?: number }).__xss)
  expect(xss).toBeUndefined()
})

test("登录取消：关闭弹窗后给出可理解的反馈", async ({ page, context }) => {
  await page.goto(`${backendOrigin}/static.html?nologin=1`)
  await context.route("**/api/auth/sdk/authorize**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<html><body>等待授权</body></html>" }),
  )
  const chat = chatLocator(page)
  const loginButton = chat.getByRole("button").first()
  await expect(loginButton).toBeVisible({ timeout: 10_000 })

  const popupPromise = context.waitForEvent("page")
  await loginButton.click()
  const popup = await popupPromise
  await popup.close()
  await expect(chat.getByText(/关闭|未完成|失败/)).toBeVisible({ timeout: 10_000 })
})

test("Vue 宿主：自定义元素直接可用，v-if 卸载不报错", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const errors: string[] = []
  page.on("pageerror", (err) => errors.push(String(err)))
  await page.goto(`${backendOrigin}/vue.html`)

  const chat = page.locator("blade-chat")
  await expect(chat.locator("textarea")).toBeVisible({ timeout: 15_000 })
  await page.evaluate(() => (window as never as { __vueToggle: () => void }).__vueToggle())
  await expect(chat).toHaveCount(0)
  await page.evaluate(() => (window as never as { __vueToggle: () => void }).__vueToggle())
  await expect(page.locator("blade-chat").locator("textarea")).toBeVisible({ timeout: 15_000 })
  expect(errors).toEqual([])
})

test("Vue 宿主：工具步骤在执行中和结束后都可见，也可手动收起", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/vue.html`)

  const chat = chatLocator(page)
  await chat.evaluate(async (element) => {
    await (element as Element & { waitForSession: () => Promise<unknown> }).waitForSession()
  })
  const input = chat.locator("textarea")
  await input.fill("运行 pwd 工具测试")
  await input.press("Enter")

  const row = chat.locator('[part="tool-row"]')
  await expect(row).toBeVisible()
  const summary = chat.getByTestId("assistant-execution-summary")
  await expect(summary).toContainText("正在执行")
  await expect(summary).toContainText("执行完成")
  await expect(row).toBeVisible()
  await expect(summary).toHaveAttribute("aria-expanded", "true")
  await summary.click()
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  await summary.click()
  await expect(summary).toHaveAttribute("aria-expanded", "true")
  await expect(row).toBeVisible()
})

test("Embedded chat uploads and sends a file attachment", async ({ page }) => {
  const sentFrames: string[] = []
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => sentFrames.push(payload.toString()))
  })
  await seedToken(page, backendOrigin)
  await page.route("**/api/sessions/*/upload/**", async (route) => {
    expect(route.request().method()).toBe("POST")
    expect(route.request().postData()).toContain("report.txt")
    await route.fulfill({ json: {
      uploaded: ["report.txt"],
      failed: [],
      results: [{ index: 0, path: "report.txt" }],
    } })
  })
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  await chat.getByRole("button", { name: "添加内容" }).click()
  await expect(chat.getByRole("button", { name: "设备" })).toHaveCount(0)
  await chat.getByRole("button", { name: "添加文件" }).click()
  const chooser = page.waitForEvent("filechooser")
  await chat.getByRole("button", { name: "上传文件", exact: true }).click()
  await (await chooser).setFiles({
    name: "report.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("A report"),
  })
  const pending = chat.getByRole("list", { name: "待发送附件" })
  await expect(pending).toContainText("report.txt")
  const send = chat.locator('[part="input-toolbar"]').getByRole("button")
  await expect(send).toBeEnabled()
  await send.click()
  await expect(pending).toBeHidden()
  await expect.poll(() => sentFrames.some((frame) =>
    (frame.includes("chat:append") || frame.includes("chat:send")) && frame.includes("report.txt"),
  )).toBe(true)
})

test("file:// 裸 HTML：opaque origin 走完弹窗授权并可对话", async ({ page, context }) => {
  const fileUrl = `file://${join(fixtures, "file-local.html")}?backend=${encodeURIComponent(backendOrigin)}`
  await page.goto(fileUrl)
  const chat = chatLocator(page)
  const loginButton = chat.getByRole("button").first()
  await expect(loginButton).toBeVisible({ timeout: 10_000 })

  const popupPromise = context.waitForEvent("page")
  await loginButton.click()
  await popupPromise
  await waitChatReady(page)

  const input = chat.locator("textarea")
  await input.fill("来自本地文件页面")
  await input.press("Enter")
  await expect(chat.getByText("echo: 来自本地文件页面")).toBeVisible({ timeout: 10_000 })
})

test("受控 sessionId 回填：自动建会话后写回 session-id，消息不消失", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/writeback.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  await expect
    .poll(() => chat.getAttribute("session-id"))
    .not.toBeNull()

  const input = chat.locator("textarea")
  await input.fill("回填后发送")
  await input.press("Enter")
  await expect(chat.getByText("echo: 回填后发送")).toBeVisible({ timeout: 10_000 })
})

test("attach：把业务数据注入输入框，可随消息发送", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/static.html`)
  await waitChatReady(page)

  await page.evaluate(async () => {
    const w = window as never as { BladeAgent: { getChat: (el: Element) => Promise<{ attach: (l: string, d: unknown) => void }> } }
    const chat = await w.BladeAgent.getChat(document.querySelector("blade-chat") as Element)
    chat.attach("选中点位", { lng: 116.4, lat: 39.9 })
  })
  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  await expect(input).toHaveValue(/选中点位/)
  await input.press("Enter")
  await expect(chat.getByText(/echo:.*选中点位/)).toBeVisible({ timeout: 10_000 })
})

test("样式定制：语义锚点、::part 与内嵌 <style> 都能压过 SDK 默认样式", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await page.goto(`${backendOrigin}/customize.html`)
  await waitChatReady(page)

  const chat = chatLocator(page)
  const input = chat.locator("textarea")
  await input.fill("样式")
  await page.locator("blade-chat").first().locator('[part="input-toolbar"] button').click()
  await expect(chat.getByText("echo: 样式")).toBeVisible({ timeout: 10_000 })

  const styles = await page.evaluate(() => {
    const shadow = (document.querySelector("blade-chat") as Element & { shadowRoot: ShadowRoot })
      .shadowRoot
    const pick = (part: string, property: string) => {
      const node = shadow.querySelector(`[part="${part}"]`)
      return node ? getComputedStyle(node).getPropertyValue(property) : null
    }
    return {
      assistantTextSize: pick("assistant-text", "font-size"),
      toolbarGap: pick("input-toolbar", "gap"),
      assistantTextColor: pick("assistant-text", "color"),
      inputInnerBorder: pick("input-inner", "border-top-color"),
      partCount: shadow.querySelectorAll("[part]").length,
      anchorCount: shadow.querySelectorAll("[class*='blade-chat']").length,
    }
  })

  expect(styles.assistantTextSize).toBe("30px")
  expect(styles.toolbarGap).toBe("20px")
  expect(styles.assistantTextColor).toBe("rgb(0, 128, 0)")
  expect(styles.inputInnerBorder).toBe("rgb(0, 0, 255)")
  expect(styles.partCount).toBeGreaterThan(8)
  expect(styles.anchorCount).toBeGreaterThan(8)
})

test("层序：宿主先加载的普通 CSS 也能压过 SDK 兜底（不需要 !important）", async ({ page }) => {
  await page.goto(`${backendOrigin}/layer-override.html`)

  const styles = await page.evaluate(() => {
    const scroll = getComputedStyle(document.querySelector(".blade-chat-messages-scroll") as Element)
    const bubble = getComputedStyle(document.querySelector(".blade-chat-user-bubble") as Element)
    return {
      scrollPaddingLeft: scroll.paddingLeft,
      bubbleBackground: bubble.backgroundColor,
      bubbleRadius: bubble.borderTopLeftRadius,
    }
  })

  expect(styles.scrollPaddingLeft).toBe("3px")
  expect(styles.bubbleBackground).toBe("rgb(255, 0, 0)")
  expect(styles.bubbleRadius).toBe("24px")
})

test("层序：SDK 自己那几条要压过工具类的规则仍然生效", async ({ page }) => {
  await page.goto(`${backendOrigin}/layer-override.html`)

  const styles = await page.evaluate(() => {
    const narrow = document.querySelector("#narrow") as HTMLElement
    const col = narrow.querySelector(".blade-chat-user-col") as HTMLElement
    const code = narrow.querySelector(".blade-chat-codeblock-body code") as HTMLElement
    const pre = narrow.querySelector(".blade-chat-codeblock-body") as HTMLElement
    return {
      containerWidth: narrow.clientWidth,
      colMaxWidth: getComputedStyle(col).maxWidth,
      // 围栏代码块里的 <code> 不带内联 code 的留白（streamdown 给的 px-1.5 py-0.5 必须被压掉），
      // 字号继承 prose 的 0.9em
      codePaddingLeft: getComputedStyle(code).paddingLeft,
      codeFontSize: getComputedStyle(code).fontSize,
      codeBackground: getComputedStyle(code).backgroundColor,
      preFontSize: getComputedStyle(pre).fontSize,
    }
  })

  expect(styles.containerWidth).toBeLessThan(480)
  expect(styles.colMaxWidth).toBe("88%")
  expect(styles.codePaddingLeft).toBe("0px")
  expect(styles.codeBackground).toBe("rgba(0, 0, 0, 0)")
  expect(styles.preFontSize).toBe("13.5px")
  expect(styles.codeFontSize).toBe("12.15px")
})

test("层序：移动端聚焦不缩放的守卫压过 text-sm", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  const page = await context.newPage()
  await page.goto(`${backendOrigin}/layer-override.html`)

  const size = await page.evaluate(() => {
    const textarea = document.querySelector("#narrow .blade-chat-textarea") as HTMLElement
    return { fontSize: getComputedStyle(textarea).fontSize, coarse: matchMedia("(hover: none) and (pointer: coarse)").matches }
  })

  expect(size.coarse).toBe(true)
  expect(size.fontSize).toBe("16px")
  await context.close()
})
