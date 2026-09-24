/**
 * <blade-chat> 冻结契约门禁（#3057 硬性约定 I1，以 npm 2610.0.0 的行为为基线）。
 *
 * 已接入的客户升级后不改一行代码也要继续可用，所以下面每条用例都对应一项对外契约：
 *   - 属性 base-url / session-id / model / theme：初始值生效，运行时修改后组件响应
 *   - 事件 blade-session-ready（detail.session）、blade-session-created（detail.sessionId）、
 *     window 上的 blade-agent:ready（detail 为 BladeAgent）
 *   - 脚本地址 /sdk/blade-agent.js
 *   - BladeAgent.getChat(el) 返回对象的 sessionId / onCommand / attach / insertText / send
 *   - 在 blade-chat 元素上覆盖 CSS 变量（HSL 三元组）生效
 *   - ::part 名（逐个 part 的渲染验证在 contract-parts.spec.ts）
 *   - 凭据：已登录时 REST 带 `Authorization: Bearer`、Socket.IO 握手带 `auth.token`；
 *     令牌无效时进入登录引导而不是静默成功（mock 按真实后端的方式校验，见 mock-server.mjs）
 *
 * 规则：
 *   - 这是门禁，不是普通回归测试。后续重构（包括换实现、换构建方式、换内部类名）
 *     必须让这些用例原样通过，**不得为了过门禁修改用例语义**（改断言含义、放宽条件、
 *     删用例、加 skip 都算）。确需改变契约，先由维护者改 #3057 的 I1 并在 PR 说明。
 *   - 用例只经由接入文档公开的方式操作组件：属性、事件、BladeAgent.getChat、CSS 变量、
 *     ::part。不读内部类名、不读 data-* 内部状态、不依赖 React 结构，所以换实现不应导致误报。
 *   - 不冻结具体配色数值：#3057 已确认 <blade-chat> 默认外观会统一为产品外观，
 *     这里只断言「深色确实比浅色暗」「覆盖值确实生效」。
 *   - 已由 embed.spec.ts 覆盖、且语义已满足契约的项不重复造：
 *     onCommand 行为见「页面协作：onCommand 收到智能体指令」，attach 行为见
 *     「attach：把业务数据注入输入框」，::part(assistant-text / input-toolbar) 见
 *     「样式定制」，跨域 base-url 见「跨域」，自动建会话后回填 session-id 见「受控 sessionId 回填」。
 *     那几条同样属于门禁范围，一样不得改语义。
 */
import { expect, test, type Page, type Request } from "@playwright/test"
import { access, cp, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error 纯 JS 模块
import { MOCK_TOKEN, startMockServer } from "../mock-server.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, "..", "fixtures")
// 生产里 /sdk/blade-agent.js 就是 apps/web/public/sdk/blade-agent.js（Vite 把 public/ 原样拷进 dist）
const embedArtifact = join(here, "..", "..", "apps", "web", "public", "sdk", "blade-agent.js")

// 与 embed.spec.ts 的端口错开：两个文件的 beforeAll/afterAll 各管各的 server
const BACKEND_PORT = 8641
const OTHER_BACKEND_PORT = 8642
const backendOrigin = `http://localhost:${BACKEND_PORT}`
const otherBackendOrigin = `http://localhost:${OTHER_BACKEND_PORT}`

let backend: { close: () => Promise<unknown> }
let otherBackend: { close: () => Promise<unknown> }

test.beforeAll(async () => {
  await mkdir(join(fixtures, "sdk"), { recursive: true })
  await cp(embedArtifact, join(fixtures, "sdk", "blade-agent.js"))
  backend = await startMockServer({ port: BACKEND_PORT, staticDir: fixtures })
  otherBackend = await startMockServer({ port: OTHER_BACKEND_PORT, staticDir: fixtures })
})

test.afterAll(async () => {
  await backend?.close()
  await otherBackend?.close()
})

// ------------------------------------------------------------------ 工具

type ChatElement = HTMLElement & {
  __created: string[]
  __ready: Array<{ sessionId: string }>
}
type ContractWindow = Window & {
  __chat: ChatElement
  __readyEvents: Array<{ detailIsGlobal: boolean; hasGetChat: boolean }>
  mountChat: (attrs?: Record<string, string>) => ChatElement
  BladeAgent: {
    getChat: (el: Element) => Promise<{
      sessionId: string
      onCommand: unknown
      attach: unknown
      insertText: (text: string) => void
      send: (text: string) => Promise<boolean>
    }>
  }
}

/** 预置 token（等价于登录过），聚焦被测契约；登录流程在 embed.spec.ts。 */
async function seedToken(page: Page, ...baseUrls: string[]) {
  await seedTokenValue(page, MOCK_TOKEN as string, baseUrls)
}

async function seedTokenValue(page: Page, token: string, baseUrls: string[]) {
  await page.addInitScript(
    ([keys, value]) => {
      for (const key of keys) localStorage.setItem(key, value)
    },
    [baseUrls.map((url) => `blade-sdk-token:${url}`), token] as const,
  )
}

async function openContractPage(page: Page, query = "") {
  await page.goto(`${backendOrigin}/contract.html${query}`)
}

/** 页面发出的「新建会话」请求（POST /api/sessions）。 */
function trackSessionCreates(page: Page): Request[] {
  const creates: Request[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/sessions") {
      creates.push(request)
    }
  })
  return creates
}

/** 用后端 REST 直接建一个会话（模拟接入方自己管理会话 id 的场景）。 */
async function createSessionViaRest(page: Page, origin = backendOrigin): Promise<string> {
  const response = await page.request.post(`${origin}/api/sessions`, {
    data: {},
    headers: { Authorization: `Bearer ${MOCK_TOKEN}` },
  })
  const body = (await response.json()) as { session_id: string }
  return body.session_id
}

async function waitReadyCount(page: Page, count: number) {
  await page.waitForFunction(
    (n) => ((window as never as ContractWindow).__chat?.__ready.length ?? 0) >= n,
    count,
    { timeout: 15_000 },
  )
}

function readyIds(page: Page) {
  return page.evaluate(() =>
    (window as never as ContractWindow).__chat.__ready.map((session) => session?.sessionId),
  )
}

function createdIds(page: Page) {
  return page.evaluate(() => [...(window as never as ContractWindow).__chat.__created])
}

function chatLocator(page: Page) {
  return page.locator("blade-chat").first()
}

/** 读 Shadow DOM 内某个 part 的计算样式（part 名本身就是冻结契约）。 */
function partStyle(page: Page, part: string, property: string) {
  return page.evaluate(
    ([name, prop]) => {
      const node = (window as never as ContractWindow).__chat.shadowRoot?.querySelector(
        `[part~="${name}"]`,
      )
      return node ? getComputedStyle(node).getPropertyValue(prop) : null
    },
    [part, property] as const,
  )
}

/** 背景色的相对亮度（0 黑 ~ 1 白），用来判断深浅而不冻结具体色值。 */
function backgroundLuminance(page: Page) {
  return page.evaluate(() => {
    const root = (window as never as ContractWindow).__chat.shadowRoot?.querySelector('[part~="root"]')
    if (!root) return null
    const [r, g, b] = (getComputedStyle(root).backgroundColor.match(/[\d.]+/g) ?? []).map(Number)
    const channel = (value: number) => {
      const c = value / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
  })
}

/** 让浏览器把 CSS 颜色换算成计算值字符串（rgb(...)），避免手算 HSL。 */
function resolveColor(page: Page, css: string) {
  return page.evaluate((value) => {
    const probe = document.createElement("div")
    probe.style.color = value
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    return resolved
  }, css)
}

async function sendViaInput(page: Page, text: string) {
  const input = chatLocator(page).locator("textarea")
  await input.fill(text)
  await input.press("Enter")
  await expect(chatLocator(page).getByText(`echo: ${text}`)).toBeVisible({ timeout: 10_000 })
}

// ------------------------------------------------------------------ 脚本地址与全局对象

test("契约·脚本地址：/sdk/blade-agent.js 可加载，注册 <blade-chat> 并挂出 BladeAgent.getChat", async ({ page }) => {
  // 构建产物落在 public/sdk/blade-agent.js，发布后即 <后端>/sdk/blade-agent.js
  await access(embedArtifact)

  const scriptResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/sdk/blade-agent.js",
  )
  await openContractPage(page)
  const response = await scriptResponse
  expect(response.status()).toBe(200)

  const globals = await page.evaluate(() => ({
    defined: Boolean(customElements.get("blade-chat")),
    getChat: typeof (window as never as ContractWindow).BladeAgent?.getChat,
  }))
  expect(globals).toEqual({ defined: true, getChat: "function" })
})

// ------------------------------------------------------------------ 事件

test("契约·事件 blade-agent:ready：同步加载时在 window 上派发，detail 就是 BladeAgent", async ({ page }) => {
  await openContractPage(page)
  const events = await page.evaluate(() => (window as never as ContractWindow).__readyEvents)
  expect(events).toEqual([{ detailIsGlobal: true, hasGetChat: true }])
})

test("契约·事件 blade-agent:ready：异步注入脚本时业务代码可靠等到它", async ({ page }) => {
  await openContractPage(page, "?no-sdk=1")
  const result = await page.evaluate(
    () =>
      new Promise<{ detailIsGlobal: boolean; hasGetChat: boolean }>((resolve) => {
        window.addEventListener(
          "blade-agent:ready",
          (event) => {
            const detail = (event as CustomEvent).detail
            resolve({
              detailIsGlobal: detail === (window as never as ContractWindow).BladeAgent,
              hasGetChat: typeof detail?.getChat === "function",
            })
          },
          { once: true },
        )
        const script = document.createElement("script")
        script.src = "/sdk/blade-agent.js"
        script.async = true
        document.head.appendChild(script)
      }),
  )
  expect(result).toEqual({ detailIsGlobal: true, hasGetChat: true })
})

test("契约·事件 blade-session-created：自动建会话时派发一次，detail.sessionId 即新会话 id", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/sessions",
  )
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  const created = (await (await createResponse).json()) as { session_id: string }

  await waitReadyCount(page, 1)
  expect(await createdIds(page)).toEqual([created.session_id])
  const chatId = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    return (await w.BladeAgent.getChat(w.__chat)).sessionId
  })
  expect(chatId).toBe(created.session_id)
})

test("契约·事件 blade-session-ready：会话就绪时派发，detail.session 与 getChat() 是同一个会话对象", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)

  const result = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    const fromEvent = w.__chat.__ready[0]
    const fromGetChat = await w.BladeAgent.getChat(w.__chat)
    return {
      same: fromEvent === (fromGetChat as unknown),
      sessionIdType: typeof fromEvent?.sessionId,
      readyCount: w.__chat.__ready.length,
    }
  })
  expect(result).toEqual({ same: true, sessionIdType: "string", readyCount: 1 })
})

// ------------------------------------------------------------------ 属性

test("契约·属性 session-id：初始值连接既有会话，不新建会话、不派发 blade-session-created", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const existingId = await createSessionViaRest(page)
  const creates = trackSessionCreates(page)
  await openContractPage(page)
  await page.evaluate(
    ([url, id]) => (window as never as ContractWindow).mountChat({ "base-url": url, "session-id": id }),
    [backendOrigin, existingId] as const,
  )
  await waitReadyCount(page, 1)

  expect(await readyIds(page)).toEqual([existingId])
  expect(await createdIds(page)).toEqual([])
  expect(creates).toHaveLength(0)
  const chatId = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    return (await w.BladeAgent.getChat(w.__chat)).sessionId
  })
  expect(chatId).toBe(existingId)
})

test("契约·属性 session-id：运行时改成另一个会话，组件切过去、显示该会话的历史并重新派发 blade-session-ready", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const sessionA = await createSessionViaRest(page)
  const sessionB = await createSessionViaRest(page)
  await openContractPage(page)
  await page.evaluate(
    ([url, id]) => (window as never as ContractWindow).mountChat({ "base-url": url, "session-id": id }),
    [backendOrigin, sessionA] as const,
  )
  await waitReadyCount(page, 1)
  await sendViaInput(page, "来自会话A")

  // 切到 B：A 的消息不再显示，就绪事件带上 B，getChat 拿到 B
  await page.evaluate((id) => (window as never as ContractWindow).__chat.setAttribute("session-id", id), sessionB)
  await waitReadyCount(page, 2)
  expect(await readyIds(page)).toEqual([sessionA, sessionB])
  await expect(chatLocator(page).getByText("echo: 来自会话A")).toHaveCount(0)
  const chatId = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    return (await w.BladeAgent.getChat(w.__chat)).sessionId
  })
  expect(chatId).toBe(sessionB)

  // 切回 A：从后端历史恢复出之前的对话
  await page.evaluate((id) => (window as never as ContractWindow).__chat.setAttribute("session-id", id), sessionA)
  await waitReadyCount(page, 3)
  expect((await readyIds(page))[2]).toBe(sessionA)
  await expect(chatLocator(page).getByText("echo: 来自会话A")).toBeVisible({ timeout: 10_000 })
  expect(await createdIds(page)).toEqual([])
})

test("契约·属性 base-url：未设置时不连接；运行时设置后开始连接，先行调用的 getChat 随之就绪", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const creates = trackSessionCreates(page)
  await openContractPage(page)
  await page.evaluate(() => {
    const w = window as never as ContractWindow & { __pendingChat?: Promise<string> }
    const el = w.mountChat()
    // 接入方可能先拿 getChat 再异步决定后端地址
    w.__pendingChat = w.BladeAgent.getChat(el).then((chat) => chat.sessionId)
  })
  await page.waitForTimeout(500)
  expect(creates).toHaveLength(0)
  expect(await createdIds(page)).toEqual([])

  await page.evaluate((url) => (window as never as ContractWindow).__chat.setAttribute("base-url", url), backendOrigin)
  await waitReadyCount(page, 1)
  const pendingId = await page.evaluate(
    () => (window as never as { __pendingChat: Promise<string> }).__pendingChat,
  )
  expect(pendingId).toBe((await createdIds(page))[0])
  expect(creates).toHaveLength(1)
  expect(new URL(creates[0].url()).origin).toBe(backendOrigin)
  await sendViaInput(page, "设置地址后发送")
})

test("契约·属性 base-url：运行时换成另一个后端地址，之后的请求与实时连接都走新地址且可继续对话", async ({ page }) => {
  await seedToken(page, backendOrigin, otherBackendOrigin)
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)
  const sessionId = (await readyIds(page))[0]

  const requestsToOther: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin === otherBackendOrigin && url.pathname.startsWith("/api/")) {
      requestsToOther.push(url.pathname)
    }
  })
  const otherHandshakesBefore = (await socketHandshakes(page, otherBackendOrigin)).length
  const oldSendsBefore = (await chatSends(page, backendOrigin, sessionId)).length
  await page.evaluate(
    (url) => (window as never as ContractWindow).__chat.setAttribute("base-url", url),
    otherBackendOrigin,
  )
  await waitReadyCount(page, 2)
  expect(requestsToOther.length).toBeGreaterThan(0)
  // 实时连接也换到新后端，并带着这个后端的凭据
  const newHandshakes = (await socketHandshakes(page, otherBackendOrigin)).slice(otherHandshakesBefore)
  expect(newHandshakes.length).toBeGreaterThan(0)
  expect(newHandshakes.every((handshake) => handshake.token === MOCK_TOKEN)).toBe(true)

  await sendViaInput(page, "换地址后发送")
  // 消息由新后端接收；旧后端在切换之后不再收到这个会话的消息
  expect(await chatSends(page, otherBackendOrigin, sessionId)).toHaveLength(1)
  expect((await chatSends(page, backendOrigin, sessionId)).length).toBe(oldSendsBefore)
})

test("契约·属性 model：初始值作为自动建会话的模型", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const creates = trackSessionCreates(page)
  await openContractPage(page)
  await page.evaluate(
    (url) => (window as never as ContractWindow).mountChat({ "base-url": url, model: "contract-model-a" }),
    backendOrigin,
  )
  await waitReadyCount(page, 1)
  expect(creates).toHaveLength(1)
  expect(creates[0].postDataJSON()).toMatchObject({ model: "contract-model-a" })
})

test("契约·属性 model：运行时修改在建会话时取最新值，且不打断已连接的会话", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const creates = trackSessionCreates(page)
  await openContractPage(page)
  // 建会话前改 model：以最新值为准
  await page.evaluate(() => {
    const w = window as never as ContractWindow
    const el = w.mountChat({ model: "contract-model-old" })
    el.setAttribute("model", "contract-model-new")
  })
  await page.evaluate((url) => (window as never as ContractWindow).__chat.setAttribute("base-url", url), backendOrigin)
  await waitReadyCount(page, 1)
  expect(creates).toHaveLength(1)
  expect(creates[0].postDataJSON()).toMatchObject({ model: "contract-model-new" })

  // 已连接后再改 model：当前会话保持不变（不新建、不丢消息）
  const [sessionId] = await createdIds(page)
  await sendViaInput(page, "改模型前的消息")
  await page.evaluate(() => (window as never as ContractWindow).__chat.setAttribute("model", "contract-model-later"))
  await page.waitForTimeout(500)
  expect(creates).toHaveLength(1)
  await expect(chatLocator(page).getByText("echo: 改模型前的消息")).toBeVisible()
  const chatId = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    return (await w.BladeAgent.getChat(w.__chat)).sessionId
  })
  expect(chatId).toBe(sessionId)
})

test("契约·属性 theme：dark 为深色，light 或不设为浅色，运行时修改即时生效", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.evaluate(
    (url) => (window as never as ContractWindow).mountChat({ "base-url": url, theme: "dark" }),
    backendOrigin,
  )
  await waitReadyCount(page, 1)
  const setTheme = (value: string | null) =>
    page.evaluate((next) => {
      const el = (window as never as ContractWindow).__chat
      if (next === null) el.removeAttribute("theme")
      else el.setAttribute("theme", next)
    }, value)

  // 只断言深浅，不冻结具体色值（#3057 已确认默认外观会调整）
  await expect.poll(() => backgroundLuminance(page)).toBeLessThan(0.2)
  await setTheme("light")
  await expect.poll(() => backgroundLuminance(page)).toBeGreaterThan(0.6)
  await setTheme("dark")
  await expect.poll(() => backgroundLuminance(page)).toBeLessThan(0.2)
  await setTheme(null)
  await expect.poll(() => backgroundLuminance(page)).toBeGreaterThan(0.6)
})

// ------------------------------------------------------------------ getChat 返回对象

test("契约·getChat()：返回对象具备 sessionId / onCommand / attach / insertText / send 五个成员", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)
  const shape = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    const chat = await w.BladeAgent.getChat(w.__chat)
    return {
      sessionId: typeof chat.sessionId,
      onCommand: typeof chat.onCommand,
      attach: typeof chat.attach,
      insertText: typeof chat.insertText,
      send: typeof chat.send,
      matchesCreated: chat.sessionId === w.__chat.__created[0],
    }
  })
  expect(shape).toEqual({
    sessionId: "string",
    onCommand: "function",
    attach: "function",
    insertText: "function",
    send: "function",
    matchesCreated: true,
  })
})

test("契约·getChat().insertText：往输入框末尾追加文字，不发送", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)

  const input = chatLocator(page).locator("textarea")
  await input.fill("已有内容，")
  await page.evaluate(async () => {
    const w = window as never as ContractWindow
    const chat = await w.BladeAgent.getChat(w.__chat)
    chat.insertText("请分析这个区域")
    chat.insertText("。")
  })
  await expect(input).toHaveValue("已有内容，请分析这个区域。")
  await page.waitForTimeout(300)
  await expect(chatLocator(page).getByText(/echo:/)).toHaveCount(0)
})

test("契约·getChat().send：直接发出消息，界面显示该消息与回复", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)

  const accepted = await page.evaluate(async () => {
    const w = window as never as ContractWindow
    const chat = await w.BladeAgent.getChat(w.__chat)
    return chat.send("这里适合开店吗？")
  })
  expect(accepted).toBe(true)
  const chat = chatLocator(page)
  await expect(chat.getByText("echo: 这里适合开店吗？")).toBeVisible({ timeout: 10_000 })
  // 用原生 querySelector 读 part：Playwright 的穿透选择器不支持 [part~=...]
  const bubbleText = await page.evaluate(
    () =>
      (window as never as ContractWindow).__chat.shadowRoot?.querySelector('[part~="user-bubble"]')
        ?.textContent,
  )
  expect(bubbleText).toContain("这里适合开店吗？")
})

// ------------------------------------------------------------------ 样式契约

test("契约·CSS 变量：在 blade-chat 元素上覆盖 --background / --primary / --user-msg-bg，浅色主题下 Shadow DOM 内随之变色", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  await page.addStyleTag({
    content: `blade-chat.brand {
      --background: 40 100% 96%;
      --primary: 262 83% 58%;
      --user-msg-bg: 150 60% 88%;
    }`,
  })
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)
  await sendViaInput(page, "换肤")

  const background = await resolveColor(page, "hsl(40 100% 96%)")
  const primary = await resolveColor(page, "hsl(262 83% 58%)")
  const userBg = await resolveColor(page, "hsl(150 60% 88%)")
  /** Shadow DOM 里有没有元素的底色或文字色用上了主色。 */
  const usesPrimary = () =>
    page.evaluate((color) => {
      const shadow = (window as never as ContractWindow).__chat.shadowRoot
      return Array.from(shadow?.querySelectorAll("*") ?? []).some((node) => {
        const style = getComputedStyle(node)
        return style.backgroundColor === color || style.color === color
      })
    }, primary)

  // 覆盖前：不是覆盖值（证明后面的变化来自覆盖）
  expect(await partStyle(page, "root", "background-color")).not.toBe(background)
  expect(await partStyle(page, "user-bubble", "background-color")).not.toBe(userBg)
  expect(await usesPrimary()).toBe(false)

  // 运行时给元素挂上覆盖规则
  await page.evaluate(() => (window as never as ContractWindow).__chat.classList.add("brand"))
  await expect.poll(() => partStyle(page, "root", "background-color")).toBe(background)
  await expect.poll(() => partStyle(page, "user-bubble", "background-color")).toBe(userBg)
  await expect.poll(usesPrimary).toBe(true)

  // 元素内联 style 同样可以覆盖
  const inlineBg = await resolveColor(page, "hsl(200 50% 92%)")
  await page.evaluate(() =>
    (window as never as ContractWindow).__chat.style.setProperty("--background", "200 50% 92%"),
  )
  await expect.poll(() => partStyle(page, "root", "background-color")).toBe(inlineBg)
})

test("契约·::part：页面用 blade-chat::part(...) 覆盖 user-bubble 等区块生效", async ({ page }) => {
  await seedToken(page, backendOrigin)
  await openContractPage(page)
  // 基础对话流程里一定会出现的区块；其余 part 名见下一条的清单校验
  const parts = [
    "root",
    "messages",
    "messages-scroll",
    "messages-content",
    "user-row",
    "user-bubble",
    "assistant-turn",
    "assistant-text",
    "input",
    "input-inner",
    "textarea",
    "input-toolbar",
  ]
  await page.addStyleTag({
    content: [
      "blade-chat::part(user-bubble) { background-color: rgb(1, 2, 3); color: rgb(4, 5, 6); }",
      ...parts.map((part) => `blade-chat::part(${part}) { outline-color: rgb(7, 8, 9); }`),
    ].join("\n"),
  })
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)
  await sendViaInput(page, "part 覆盖")

  expect(await partStyle(page, "user-bubble", "background-color")).toBe("rgb(1, 2, 3)")
  expect(await partStyle(page, "user-bubble", "color")).toBe("rgb(4, 5, 6)")
  for (const part of parts) {
    expect(await partStyle(page, part, "outline-color"), `::part(${part})`).toBe("rgb(7, 8, 9)")
  }
})

// 原「::part 名：冻结清单里的 part 仍由组件声明」用例只检查 part 名以字面量出现在产物里，
// 已由 contract-parts.spec.ts 取代：那里对清单里每个 part 都在真实渲染的会话状态中断言
// 可见、语义正确且 ::part 样式生效，严格覆盖了原用例，所以删除它不算改门禁语义。

// ------------------------------------------------------------------ 凭据

/** 某个 mock 后端收到的某会话的 chat:send。 */
async function chatSends(page: Page, origin: string, sessionId: string): Promise<unknown[]> {
  const response = await page.request.get(`${origin}/__mock/socket-events`)
  const events = (await response.json()) as Array<{ event: string; session_id: string | null }>
  return events.filter((entry) => entry.event === "chat:send" && entry.session_id === sessionId)
}

/** mock 记下的 Socket.IO 握手（每次连接一条，含被拒的）。 */
async function socketHandshakes(page: Page, origin = backendOrigin): Promise<Array<{ token: string | null }>> {
  const response = await page.request.get(`${origin}/__mock/socket-handshakes`)
  return (await response.json()) as Array<{ token: string | null }>
}

test("契约·凭据：已登录时建会话、连接、发送都带同一个令牌（REST Bearer 头 + Socket.IO 握手 auth.token）", async ({ page }) => {
  await seedToken(page, backendOrigin)
  const handshakesBefore = (await socketHandshakes(page)).length
  const restCalls: Array<Promise<{ path: string; authorization: string | undefined }>> = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin !== backendOrigin || !url.pathname.startsWith("/api/")) return
    if (request.method() === "OPTIONS") return
    restCalls.push(
      request.allHeaders().then((headers) => ({
        path: `${request.method()} ${url.pathname}`,
        authorization: headers.authorization,
      })),
    )
  })
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  await waitReadyCount(page, 1)
  await sendViaInput(page, "带凭据发送")

  const calls = await Promise.all(restCalls)
  expect(calls.some((call) => call.path === "POST /api/sessions")).toBe(true)
  // mock 对缺失或错误的凭据一律回 401，这里再逐条确认头就是这个令牌
  for (const call of calls) {
    expect(call.authorization, call.path).toBe(`Bearer ${MOCK_TOKEN}`)
  }
  const handshakes = (await socketHandshakes(page)).slice(handshakesBefore)
  expect(handshakes.length).toBeGreaterThan(0)
  expect(handshakes.every((handshake) => handshake.token === MOCK_TOKEN)).toBe(true)
})

test("契约·凭据：令牌无效时进入登录引导而不是静默成功，重新登录后接通", async ({ page, context }) => {
  await seedTokenValue(page, "expired-or-revoked-token", [backendOrigin])
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/sessions",
  )
  await openContractPage(page)
  await page.evaluate((url) => (window as never as ContractWindow).mountChat({ "base-url": url }), backendOrigin)
  expect((await rejected).status()).toBe(401)

  // 登录引导：出现可点的登录入口，没有输入框，也没有派发会话事件
  const chat = chatLocator(page)
  const loginButton = chat.getByRole("button").first()
  await expect(loginButton).toBeVisible({ timeout: 10_000 })
  await expect(chat.locator("textarea")).toHaveCount(0)
  expect(await createdIds(page)).toEqual([])
  expect(await readyIds(page)).toEqual([])

  // 走弹窗授权拿到有效令牌后正常接通
  const popupPromise = context.waitForEvent("page")
  await loginButton.click()
  await popupPromise
  await waitReadyCount(page, 1)
  await expect(chat.locator("textarea")).toBeVisible({ timeout: 10_000 })
  await sendViaInput(page, "重新登录后发送")
})
