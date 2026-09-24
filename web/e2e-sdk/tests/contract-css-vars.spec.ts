/**
 * <blade-chat> 冻结契约门禁：CSS 变量（#3057 硬性约定 I1，以 npm 2610.0.0 的行为为基线）。
 *
 * 客户在 blade-chat 元素上写 `--primary: 262 83% 58%` 这类覆盖来换肤。变量名与 HSL 三元组
 * 格式都冻结：删掉、改名、或组件不再消费某个变量，客户的换肤就会静默失效。所以对
 * agent-react README「CSS 变量清单」里的每一个变量都要求「仍可消费」：
 *   - 颜色变量：在元素上覆盖成一个显著的 HSL 三元组，Shadow DOM 里至少有一个真实渲染的
 *     区块的计算样式随之改变；
 *   - 布局变量：按 README 说明的写法（内嵌 <style> 对 .blade-chat / 对应锚点写规则）覆盖，
 *     对应区块的尺寸随之改变。
 *
 * 「每个颜色变量都有消费者」在浅色主题下逐个验证；深色主题另有一条用例，验证元素上的
 * 覆盖在深色下同样生效（#3059 之前深色 token 声明在 Shadow DOM 内部元素上，会盖掉覆盖）。
 *
 * README 里另外提到的 `--radius`、`--input`、`--destructive-foreground` 不在冻结范围：
 * README 明确写了 SDK 自带界面不消费它们，改动不影响 SDK 外观，只是随主题一起声明、
 * 供宿主自绘 UI 使用。
 *
 * 规则与 contract.spec.ts 相同：这是门禁，后续重构必须让用例原样通过，不得为了过门禁
 * 修改用例语义。变量清单只允许新增；README 表格变了，下面的同步断言会提醒更新。
 */
import { expect, test, type Page } from "@playwright/test"
import { cp, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error 纯 JS 模块
import { MOCK_TOKEN, advanceSampleSession, seedSampleSession, startMockServer } from "../mock-server.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, "..", "..")
const fixtures = join(here, "..", "fixtures")
const embedArtifact = join(webRoot, "apps", "web", "public", "sdk", "blade-agent.js")
const readmePath = join(webRoot, "packages", "agent-react", "README.md")
const samplesDir = join(webRoot, "packages", "agent-client", "tests", "fixtures", "chat-consistency", "samples")

const PORT = 8681
const origin = `http://localhost:${PORT}`
let server: { close: () => Promise<unknown> }

/** 来源：packages/agent-react/README.md「CSS 变量清单」表格。只允许新增。 */
const COLOR_VARIABLES = [
  // 基础色
  "--background", "--foreground", "--card", "--card-foreground", "--popover", "--popover-foreground",
  // 语义色
  "--primary", "--primary-foreground", "--muted", "--muted-foreground", "--accent",
  "--accent-foreground", "--destructive", "--border", "--ring",
  // 用户消息专用
  "--user-msg-bg", "--user-msg-fg", "--user-msg-border",
] as const
const LAYOUT_VARIABLES = [
  "--blade-chat-gutter", "--blade-chat-turn-gap",
  "--blade-chat-queue-gutter", "--blade-chat-pin-spacer", "--blade-chat-input-top-border",
] as const

/** 覆盖用的显著值（HSL 三元组，与 README 规定的格式一致）。 */
const OVERRIDE_HSL = "271 91% 37%"

test.beforeAll(async () => {
  await mkdir(join(fixtures, "sdk"), { recursive: true })
  await cp(embedArtifact, join(fixtures, "sdk", "blade-agent.js"))
  server = await startMockServer({ port: PORT, staticDir: fixtures })
})

test.afterAll(async () => {
  await server?.close()
})

// ------------------------------------------------------------------ 工具

type ChatWindow = Window & {
  mountChat: (attrs?: Record<string, string>, styleText?: string) => HTMLElement & { __ready: unknown[] }
  BladeAgent: {
    getChat: (el: Element) => Promise<{ send: (content: unknown) => Promise<boolean> }>
  }
}

// biome-ignore lint/suspicious/noExplicitAny: 样本是外部 JSON，用例只按路径读字段
type Sample = any

async function loadSample(name: string): Promise<Sample> {
  return JSON.parse(await readFile(join(samplesDir, `${name}.json`), "utf8"))
}

async function openPage(page: Page) {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`blade-sdk-token:${origin}`, MOCK_TOKEN as string] as const,
  )
  await page.goto(`${origin}/contract.html`)
}

/** 挂一个 <blade-chat id=...>，等它就绪。 */
async function mount(page: Page, id: string, attrs: Record<string, string> = {}, styleText = "") {
  await page.evaluate(
    ([elementId, url, extra, style]) => {
      ;(window as never as ChatWindow).mountChat({ id: elementId, "base-url": url, ...extra }, style)
    },
    [id, origin, attrs, styleText] as const,
  )
  await page.waitForFunction(
    (elementId) => ((document.getElementById(elementId) as never as { __ready?: unknown[] })?.__ready?.length ?? 0) > 0,
    id,
    { timeout: 15_000 },
  )
}

/** 用 getChat().send 发一条消息，等 mock 回复并收尾（chat:end 在回复出现后 50ms）。 */
async function sendAndSettle(page: Page, id: string, content: unknown, reply: string) {
  const accepted = await page.evaluate(
    async ([elementId, message]) => {
      const w = window as never as ChatWindow
      return (await w.BladeAgent.getChat(document.getElementById(elementId) as Element)).send(message)
    },
    [id, content] as const,
  )
  expect(accepted).toBe(true)
  await expect(page.locator(`#${id}`).getByText(reply).first()).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(300)
}

/** 某个 <blade-chat> 里某个 part 的计算样式 / 位置。 */
function partMetrics(page: Page, id: string, part: string) {
  return page.evaluate(
    ([elementId, name]) => {
      const node = document.getElementById(elementId)?.shadowRoot?.querySelector(`[part~="${name}"]`)
      if (!node) return null
      const style = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      return {
        paddingLeft: style.paddingLeft,
        paddingRight: style.paddingRight,
        paddingBottom: Number.parseFloat(style.paddingBottom),
        borderTopWidth: style.borderTopWidth,
        borderTopColor: style.borderTopColor,
        top: rect.top,
        bottom: rect.bottom,
      }
    },
    [id, part] as const,
  )
}

// ------------------------------------------------------------------ 用例

test("契约·CSS 变量：清单与 agent-react README「CSS 变量清单」表格一致", async () => {
  const readme = await readFile(readmePath, "utf8")
  const section = readme.split("### CSS 变量清单")[1]?.split("\n### ")[0] ?? ""
  const tableRows = section.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---"))
  const documented = new Set(
    tableRows.slice(1).flatMap((row) => Array.from(row.matchAll(/`(--[a-z][a-z-]*)`/g), (match) => match[1])),
  )
  expect([...documented].sort()).toEqual([...COLOR_VARIABLES, ...LAYOUT_VARIABLES].sort())
})

test("契约·CSS 变量：每个颜色变量在元素上覆盖后，至少一个真实渲染的区块随之变色（浅色主题）", async ({ page }) => {
  test.setTimeout(90_000)
  await openPage(page)

  // 一页里放齐各种会话状态，让每个变量都有真实渲染的消费者
  const askSample = await loadSample("ask-unanswered")
  const queueSample = await loadSample("queue")
  const errorSample = await loadSample("error-turn")
  const textSample = await loadSample("text-reply")
  const errorFrame = errorSample.frames.findIndex((frame: { event: string }) => frame.event === "system:error")
  const errorSession = seedSampleSession(errorSample, { frames: errorFrame })
  const app = {
    sourceId: "vars-app",
    resourceUri: "ui://sales/chart",
    mimeType: "text/html;profile=mcp-app",
    resourceMeta: { ui: {} },
    toolInput: {},
    toolResult: { content: [] },
  }
  const sessions: Record<string, string> = {
    ask: seedSampleSession(askSample),
    plan: seedSampleSession(await loadSample("plan-update")),
    queue: seedSampleSession(queueSample, {
      frames: queueSample.frames.findIndex((frame: { event: string }) => frame.event === "chat:end"),
    }),
    tools: seedSampleSession(await loadSample("tool-error")),
    error: errorSession,
    followup: seedSampleSession(textSample, {
      sessionInfo: { replay_state: { status: "replay", speed: 1, source_session_id: "vars-source" } },
      mcpApps: { [app.sourceId]: { ...app, html: "<main>chart</main>", plugin: "看板" } },
      // biome-ignore lint/suspicious/noExplicitAny: 样本 turn 是外部 JSON
      patchTurns: (turns: any[]) =>
        turns.map((turn, index) =>
          index === turns.length - 1
            ? {
                ...turn,
                memory_refs: [{ id: 1, content_preview: "偏好简短", skill_name: null }],
                post_chat_followup: {
                  assistant_entry_id: turn.turn_id,
                  recaption: "已完成",
                  suggestions: ["再来一版"],
                  // 成果卡片：--card-foreground 的消费者
                  final_artifacts: [{ kind: "link", target: "https://example.com/report", label: "季度报表" }],
                  feedback_eligible: false,
                  feedback_scope: "latest_result",
                },
                blocks: [
                  ...turn.blocks,
                  {
                    type: "tool_ui",
                    tool_call_id: "vars-app-call",
                    content: { target: "inline", height: 200, resourceUri: app.resourceUri, mcpApp: app },
                  },
                ],
              }
            : turn,
        ),
    }),
  }
  // 关掉过渡与动画（用接入文档第 4 层的内嵌 <style>）：否则覆盖变量后颜色是渐变过去的，
  // 取样时可能还停在旧值，上一个变量撤销时的回弹也会被误算到下一个变量头上
  const still = "*, *::before, *::after { transition: none !important; animation: none !important; }"
  for (const [id, sessionId] of Object.entries(sessions)) {
    await mount(page, id, { "session-id": sessionId }, still)
  }
  await mount(page, "basic", {}, still)
  advanceSampleSession(errorSession, errorFrame + 1)

  // 带附件的消息、canonical 引用消息（服务端 what-if 重跑的文本格式）
  await sendAndSettle(
    page,
    "basic",
    [
      { type: "text", text: "见附件" },
      { type: "file", name: "报价单.pdf", data: "data:application/pdf;base64,JVBERi0=" },
    ],
    "echo: [多模态消息]",
  )
  await sendAndSettle(
    page,
    "basic",
    [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step2 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤2 · 汇总口径]",
      "按自然月汇总",
      "",
      "[用户输入]",
      "改成按财务月",
    ].join("\n"),
    "echo: 以下消息",
  )
  // 打开会话插件列表（弹出层）
  await page.locator("#basic").getByRole("button", { name: /插件/ }).first().click()
  // 提问卡：在「其他」里输入自定义答案（选中态 + 聚焦环），鼠标停在一个未选中的选项上（悬停态）
  await page.locator("#ask").getByRole("textbox", { name: "自定义回答" }).fill("按周汇总")
  await page.locator("#ask").locator('[part="ask-option"]').last().hover()

  const snapshot = () =>
    page.evaluate(() => {
      const properties = [
        "color", "background-color", "background-image", "border-top-color", "border-right-color",
        "border-bottom-color", "border-left-color", "outline-color", "box-shadow",
        "text-decoration-color", "fill", "stroke",
      ]
      const label = (node: Element) => {
        for (let current: Element | null = node; current; current = current.parentElement) {
          const part = current.getAttribute("part")
          if (part) return part
          const anchor = Array.from(current.classList).find((name) => name.startsWith("blade-chat-"))
          if (anchor) return anchor
        }
        return node.tagName.toLowerCase()
      }
      return Array.from(document.querySelectorAll("blade-chat")).flatMap((host) =>
        Array.from(host.shadowRoot?.querySelectorAll("*") ?? []).map((node) => {
          const style = getComputedStyle(node)
          return {
            where: `${host.id}/${label(node)}`,
            value: properties.map((property) => style.getPropertyValue(property)).join(";"),
          }
        }),
      )
    })

  // 等界面稳定：连续两次取样一致
  await expect
    .poll(
      async () => {
        const first = JSON.stringify(await snapshot())
        return first === JSON.stringify(await snapshot())
      },
      { timeout: 10_000 },
    )
    .toBe(true)
  // 两次基线之间本来就在变的（计时等）不算消费者
  const baseline = await snapshot()
  const noisy = new Set(
    (await snapshot()).flatMap((entry, index) => (entry.value !== baseline[index]?.value ? [index] : [])),
  )

  const consumers: Record<string, string[]> = {}
  for (const variable of COLOR_VARIABLES) {
    const style = await page.addStyleTag({ content: `blade-chat { ${variable}: ${OVERRIDE_HSL}; }` })
    const after = await snapshot()
    await style.evaluate((node) => node.remove())
    expect(after.length, `${variable} 覆盖后 DOM 结构不应变化`).toBe(baseline.length)
    consumers[variable] = [
      ...new Set(
        after.flatMap((entry, index) =>
          !noisy.has(index) && entry.value !== baseline[index].value ? [entry.where] : [],
        ),
      ),
    ]
  }
  test.info().annotations.push({ type: "consumers", description: JSON.stringify(consumers) })
  const unconsumed = COLOR_VARIABLES.filter((variable) => consumers[variable].length === 0)
  expect(unconsumed, `没有任何区块消费的变量；各变量的消费者：${JSON.stringify(consumers)}`).toEqual([])
})

test("契约·CSS 变量：--blade-chat-gutter / --blade-chat-turn-gap 按 README 写法覆盖后，留白与轮次间距随之改变", async ({ page }) => {
  await openPage(page)
  await mount(page, "custom", {}, ".blade-chat { --blade-chat-gutter: 37px; --blade-chat-turn-gap: 41px; }")
  await mount(page, "plain")
  await sendAndSettle(page, "custom", "间距", "echo: 间距")
  await sendAndSettle(page, "plain", "间距", "echo: 间距")

  // 消息区与输入区左右留白都跟 gutter 走
  for (const part of ["messages-scroll", "input"]) {
    expect((await partMetrics(page, "custom", part))?.paddingLeft, part).toBe("37px")
    expect((await partMetrics(page, "custom", part))?.paddingRight, part).toBe("37px")
    expect((await partMetrics(page, "plain", part))?.paddingLeft, part).not.toBe("37px")
  }
  // 轮次间距：用户消息与其后的助手回复之间的空白
  const turnGap = async (id: string) => {
    const user = await partMetrics(page, id, "user-row")
    const assistant = await partMetrics(page, id, "assistant-turn")
    return (assistant?.top ?? 0) - (user?.bottom ?? 0)
  }
  expect(Math.abs((await turnGap("custom")) - 41)).toBeLessThan(1)
  expect(Math.abs((await turnGap("plain")) - 41)).toBeGreaterThan(1)
})

test("契约·CSS 变量：--blade-chat-queue-gutter 覆盖队列面板留白，默认跟随 --blade-chat-gutter", async ({ page }) => {
  const sample = await loadSample("queue")
  const sessionId = seedSampleSession(sample, {
    frames: sample.frames.findIndex((frame: { event: string }) => frame.event === "chat:end"),
  })
  await openPage(page)
  await mount(page, "queue-own", { "session-id": sessionId }, ".blade-chat-queue { --blade-chat-queue-gutter: 29px; }")
  await mount(page, "queue-follow", { "session-id": sessionId }, ".blade-chat { --blade-chat-gutter: 37px; }")
  await mount(page, "queue-plain", { "session-id": sessionId })

  await expect.poll(async () => (await partMetrics(page, "queue-own", "queue"))?.paddingLeft).toBe("29px")
  expect((await partMetrics(page, "queue-own", "queue"))?.paddingRight).toBe("29px")
  await expect.poll(async () => (await partMetrics(page, "queue-follow", "queue"))?.paddingLeft).toBe("37px")
  const plain = (await partMetrics(page, "queue-plain", "queue"))?.paddingLeft
  expect(plain).not.toBe("29px")
  expect(plain).not.toBe("37px")
})

test("契约·CSS 变量：--blade-chat-pin-spacer 覆盖后，消息区底部补白随之增加", async ({ page }) => {
  const sessionId = seedSampleSession(await loadSample("text-reply"))
  await openPage(page)
  await mount(page, "custom", { "session-id": sessionId }, ".blade-chat { --blade-chat-pin-spacer: 53px; }")
  await mount(page, "plain", { "session-id": sessionId })

  await expect
    .poll(async () => {
      const custom = await partMetrics(page, "custom", "messages-scroll")
      const plain = await partMetrics(page, "plain", "messages-scroll")
      return Math.round((custom?.paddingBottom ?? 0) - (plain?.paddingBottom ?? 0))
    })
    .toBe(53)
})

/** 某个 part 的边框计算样式（上边）。 */
function partBorder(page: Page, id: string, part: string) {
  return page.evaluate(
    ([elementId, name]) => {
      const node = document.getElementById(elementId)?.shadowRoot?.querySelector(`[part~="${name}"]`)
      if (!node) return null
      const style = getComputedStyle(node)
      return { width: style.borderTopWidth, style: style.borderTopStyle, color: style.borderTopColor }
    },
    [id, part] as const,
  )
}

test("契约·CSS 变量：Tailwind 边框与阴影在 Shadow DOM 里可见（输入区上边框、输入框卡片、用户气泡、弹出层）", async ({ page }) => {
  // #3080：Tailwind 的 border / shadow / ring 工具类都靠 @property 注册的 --tw-* 变量，
  // @property 在 Shadow DOM 里不生效，曾导致 <blade-chat> 里所有 Tailwind 边框线型为 none、阴影消失。
  await openPage(page)
  await mount(page, "borders")
  await sendAndSettle(page, "borders", "边框", "echo: 边框")

  for (const part of ["input", "input-inner", "user-bubble"]) {
    const border = await partBorder(page, "borders", part)
    expect(border?.style, part).toBe("solid")
    expect(Number.parseFloat(border?.width ?? "0"), part).toBeGreaterThan(0)
  }
  // 会话插件列表是带 shadow-lg 的弹出层
  await page.locator("#borders").getByRole("button", { name: /插件/ }).first().click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.getElementById("borders")?.shadowRoot?.querySelectorAll("*") ?? []).some(
          (node) => getComputedStyle(node).boxShadow !== "none",
        ),
      ),
    )
    .toBe(true)
})

test("契约·CSS 变量：--blade-chat-input-top-border 在元素上覆盖后，输入区上边框随之改变", async ({ page }) => {
  await openPage(page)
  await mount(page, "custom")
  await mount(page, "plain")
  await page.addStyleTag({ content: "#custom { --blade-chat-input-top-border: 3px dashed rgb(1, 2, 3); }" })

  await expect.poll(() => partBorder(page, "custom", "input")).toEqual({
    width: "3px",
    style: "dashed",
    color: "rgb(1, 2, 3)",
  })
  const plain = await partBorder(page, "plain", "input")
  expect(plain?.style).toBe("solid")
  expect(plain?.width).toBe("1px")
})

test("契约·CSS 变量：深色主题下在元素上覆盖颜色变量，Shadow DOM 内同样随之变色", async ({ page }) => {
  await openPage(page)
  await mount(page, "dark", { theme: "dark" })
  await sendAndSettle(page, "dark", "深色", "echo: 深色")

  const override = await page.evaluate((value) => {
    const probe = document.createElement("div")
    probe.style.color = `hsl(${value})`
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    return resolved
  }, OVERRIDE_HSL)
  const pick = () =>
    page.evaluate(() => {
      const root = document.getElementById("dark")?.shadowRoot
      const style = (part: string) => {
        const node = root?.querySelector(`[part~="${part}"]`)
        return node ? getComputedStyle(node) : null
      }
      return {
        background: style("root")?.backgroundColor,
        foreground: style("root")?.color,
        userBubble: style("user-bubble")?.backgroundColor,
        inputBorder: style("input")?.borderTopColor,
      }
    })

  const before = await pick()
  // 前提：确实是深色主题，且各区块本来不是覆盖色
  expect(Object.values(before)).not.toContain(override)
  const tag = await page.addStyleTag({
    content: `#dark { --background: ${OVERRIDE_HSL}; --foreground: ${OVERRIDE_HSL}; --user-msg-bg: ${OVERRIDE_HSL}; --border: ${OVERRIDE_HSL}; }`,
  })
  await expect.poll(pick).toEqual({
    background: override,
    foreground: override,
    userBubble: override,
    inputBorder: override,
  })
  await tag.evaluate((node) => node.remove())
  await expect.poll(pick).toEqual(before)
})
