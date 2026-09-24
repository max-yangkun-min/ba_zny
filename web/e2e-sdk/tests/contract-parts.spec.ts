/**
 * <blade-chat> 冻结契约门禁：::part 名（#3057 硬性约定 I1，以 npm 2610.0.0 的行为为基线）。
 *
 * 客户用 `blade-chat::part(<名字>)` 写样式。只检查名字还在产物里不够：迁移 UI 时 part
 * 可能留在死代码里、或挂到语义不同的元素上，客户的样式照样失效。所以这里对 README
 * 「part 清单」里的每一个名字都要求：
 *   1. 在一个真实渲染出的会话状态里，Shadow DOM 中有带该 part 的**可见**元素；
 *   2. 它是语义正确的区块（提问卡里有问题和选项、队列里有队列项、计划里有步骤……）；
 *   3. 页面上写的 `blade-chat::part(<名字>)` 样式在它身上生效。
 *
 * 会话状态来自 agent-client 的聊天一致性样本（真实协议帧与 /turns 响应），由
 * mock-server.mjs 的 seedSampleSession 按真实后端规则暴露给页面；样本里没有的
 * 本轮小结、记忆引用、回放状态、MCP 应用，按 agent-client 的类型定义补字段。
 * 语义断言里的文字都从样本读出，不在这里抄写。
 *
 * 规则与 contract.spec.ts 相同：这是门禁，后续重构必须让用例原样通过，不得为了过门禁
 * 修改用例语义（改断言含义、放宽条件、删用例、加 skip 都算）。part 清单只允许新增。
 */
import { expect, test, type Page } from "@playwright/test"
import { cp, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error 纯 JS 模块
import { MOCK_TOKEN, advanceSampleSession, seedSampleSession, startMockServer } from "../mock-server.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, "..", "fixtures")
const embedArtifact = join(here, "..", "..", "apps", "web", "public", "sdk", "blade-agent.js")
const samplesDir = join(
  here, "..", "..", "packages", "agent-client", "tests", "fixtures", "chat-consistency", "samples",
)

const PORT = 8661
const origin = `http://localhost:${PORT}`
let server: {
  close: () => Promise<unknown>
  blockSockets: () => void
  unblockSockets: () => void
}

/** README「part 清单」：冻结，只允许新增。 */
const FROZEN_PARTS = [
  "root", "banner", "error-bar", "replay-bar", "mcp-app",
  "messages", "messages-scroll", "messages-content", "empty", "scroll-bottom",
  "user-row", "user-bubble", "file-card", "error-row",
  "assistant-turn", "assistant-text", "thinking", "memory-refs",
  "tool-row", "agent-loop", "ask-card", "ask-option",
  "plan", "plan-block", "queue",
  "followup", "followup-action",
  "input", "input-inner", "textarea", "input-toolbar",
] as const
type PartName = (typeof FROZEN_PARTS)[number]

/** 每个场景负责验证的 part；下面的完整性用例要求并集覆盖整份清单。 */
const SCENARIO_PARTS: Record<string, PartName[]> = {
  basic: [
    "root", "messages", "messages-scroll", "messages-content", "empty",
    "user-row", "user-bubble", "assistant-turn", "assistant-text",
    "input", "input-inner", "textarea", "input-toolbar",
  ],
  ask: ["ask-card", "ask-option"],
  plan: ["plan", "plan-block"],
  queue: ["queue"],
  subagent: ["agent-loop"],
  toolError: ["tool-row"],
  thinking: ["thinking"],
  error: ["error-bar", "error-row"],
  followup: ["replay-bar", "memory-refs", "followup", "followup-action", "mcp-app"],
  attachmentAndScroll: ["file-card", "scroll-bottom"],
  offline: ["banner"],
}

const PART_MARK = "rgb(7, 8, 9)"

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
  __chat: HTMLElement & { __ready: unknown[] }
  mountChat: (attrs?: Record<string, string>) => HTMLElement
  BladeAgent: {
    getChat: (el: Element) => Promise<{ send: (content: unknown) => Promise<boolean> }>
  }
}

// biome-ignore lint/suspicious/noExplicitAny: 样本是外部 JSON，用例只按路径读字段
type Sample = any

async function loadSample(name: string): Promise<Sample> {
  return JSON.parse(await readFile(join(samplesDir, `${name}.json`), "utf8"))
}

// biome-ignore lint/suspicious/noExplicitAny: 同上
function finalTurns(sample: Sample): any[] {
  return sample.history.snapshots.at(-1).response.turns
}

// biome-ignore lint/suspicious/noExplicitAny: 同上
function toolCalls(sample: Sample, toolName: string): any[] {
  return finalTurns(sample).flatMap((turn) => turn.tool_calls).filter((call) => call.tool_name === toolName)
}

/** 打开页面：预置令牌，并给每个冻结 part 写一条 ::part 样式。 */
async function openPage(page: Page) {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`blade-sdk-token:${origin}`, MOCK_TOKEN as string] as const,
  )
  await page.goto(`${origin}/contract.html`)
  await page.addStyleTag({
    content: FROZEN_PARTS.map((part) => `blade-chat::part(${part}) { outline-color: ${PART_MARK}; }`).join("\n"),
  })
}

async function mount(page: Page, attrs: Record<string, string>, height?: string) {
  await page.evaluate(
    ([url, extra, h]) => {
      const el = (window as never as ChatWindow).mountChat({ "base-url": url, ...extra })
      if (h) el.style.height = h
    },
    [origin, attrs, height ?? ""] as const,
  )
  await page.waitForFunction(() => (window as never as ChatWindow).__chat.__ready.length > 0, null, {
    timeout: 15_000,
  })
}

async function mountSample(page: Page, sessionId: string) {
  await mount(page, { "session-id": sessionId })
}

interface PartSnapshot {
  text: string
  outline: string
  /** 祖先元素上的 part 名（用于断言嵌套关系，如 ask-option 在 ask-card 里）。 */
  ancestors: string[]
  tag: string
}

/** 取 Shadow DOM 里带该 part 的可见元素（尺寸非零、未隐藏）。 */
function visibleParts(page: Page, part: string): Promise<PartSnapshot[]> {
  return page.evaluate((name) => {
    const shadow = (window as never as ChatWindow).__chat.shadowRoot
    if (!shadow) return []
    return Array.from(shadow.querySelectorAll(`[part~="${name}"]`))
      .filter((node) => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && node.checkVisibility({ visibilityProperty: true })
      })
      .map((node) => {
        const ancestors: string[] = []
        for (let current = node.parentElement; current; current = current.parentElement) {
          for (const token of (current.getAttribute("part") ?? "").split(/\s+/)) {
            if (token) ancestors.push(token)
          }
        }
        return {
          text: (node as HTMLElement).innerText ?? node.textContent ?? "",
          outline: getComputedStyle(node).outlineColor,
          ancestors,
          tag: node.tagName.toLowerCase(),
        }
      })
  }, part)
}

/**
 * 断言某个 part：至少一个可见元素，::part 样式生效，且满足语义条件。
 * `matches` 返回 true 的元素才算数，所以「挂到别的元素上」会被语义条件挡住。
 */
async function expectPart(
  page: Page,
  part: PartName,
  matches: (node: PartSnapshot) => boolean = () => true,
) {
  await expect
    .poll(
      async () => {
        const nodes = await visibleParts(page, part)
        const good = nodes.filter(matches)
        return {
          visible: nodes.length > 0,
          semantic: good.length > 0,
          styled: good.length > 0 && good.every((node) => node.outline === PART_MARK),
        }
      },
      { message: `::part(${part})`, timeout: 10_000 },
    )
    .toEqual({ visible: true, semantic: true, styled: true })
}

const containsAll = (...texts: string[]) => (node: PartSnapshot) => texts.every((text) => node.text.includes(text))
const inside = (part: PartName) => (node: PartSnapshot) => node.ancestors.includes(part)
const both = (...checks: Array<(node: PartSnapshot) => boolean>) => (node: PartSnapshot) =>
  checks.every((check) => check(node))

/** 点开某个 part 元素里的第一个按钮（展开折叠内容用）。 */
async function clickInside(page: Page, part: PartName, selector = "button, summary") {
  await page.evaluate(
    ([name, sel]) => {
      const shadow = (window as never as ChatWindow).__chat.shadowRoot
      const target = shadow?.querySelector(`[part~="${name}"]`)
      const control = target?.matches(sel) ? target : target?.querySelector(sel)
      ;(control as HTMLElement | null | undefined)?.click()
    },
    [part, selector] as const,
  )
}

// ------------------------------------------------------------------ 用例

test("契约·::part 清单：每个冻结的 part 都有一个真实渲染场景负责验证", () => {
  const covered = new Set(Object.values(SCENARIO_PARTS).flat())
  expect(FROZEN_PARTS.filter((part) => !covered.has(part))).toEqual([])
})

test("契约·::part 基础对话：空态、消息区、用户消息、助手正文、输入区", async ({ page }) => {
  await openPage(page)
  await mount(page, {})

  await expectPart(page, "empty", inside("messages-content"))
  expect(await visibleParts(page, "user-row")).toEqual([])

  const input = page.locator("blade-chat").locator("textarea")
  await input.fill("契约基础对话")
  await input.press("Enter")
  await expect(page.locator("blade-chat").getByText("echo: 契约基础对话")).toBeVisible({ timeout: 10_000 })

  await expectPart(page, "root", containsAll("契约基础对话", "echo: 契约基础对话"))
  await expectPart(page, "messages", both(inside("root"), containsAll("契约基础对话")))
  await expectPart(page, "messages-scroll", both(inside("messages"), containsAll("契约基础对话")))
  await expectPart(page, "messages-content", both(inside("messages-scroll"), containsAll("契约基础对话")))
  await expectPart(page, "user-row", both(inside("messages-content"), containsAll("契约基础对话")))
  await expectPart(page, "user-bubble", both(inside("user-row"), (node) => node.text.trim() === "契约基础对话"))
  await expectPart(page, "assistant-turn", both(inside("messages-content"), containsAll("echo: 契约基础对话")))
  await expectPart(page, "assistant-text", both(inside("assistant-turn"), containsAll("echo: 契约基础对话")))
  await expectPart(page, "input", inside("root"))
  await expectPart(page, "input-inner", inside("input"))
  await expectPart(page, "textarea", both(inside("input-inner"), (node) => node.tag === "textarea"))
  await expectPart(page, "input-toolbar", inside("input-inner"))
  expect(await visibleParts(page, "empty")).toEqual([])
})

test("契约·::part 提问卡：ask-card 含问题与选项，ask-option 是其中每个选项", async ({ page }) => {
  const sample = await loadSample("ask-unanswered")
  const [ask] = toolCalls(sample, "AskUserQuestion")
  const question = JSON.parse(ask.arguments).questions[0]
  const labels: string[] = question.options.map((option: { label: string }) => option.label)

  await openPage(page)
  await mountSample(page, seedSampleSession(sample))

  await expectPart(page, "ask-card", both(inside("assistant-turn"), containsAll(question.question, ...labels)))
  for (const label of labels) {
    await expectPart(page, "ask-option", both(inside("ask-card"), containsAll(label)))
  }
})

test("契约·::part 计划：plan 面板与其中的 plan-block 列出计划步骤", async ({ page }) => {
  const sample = await loadSample("plan-update")
  const latest = toolCalls(sample, "update_plan").at(-1)
  const steps: string[] = JSON.parse(latest.arguments).plan.map((item: { step: string }) => item.step)

  await openPage(page)
  await mountSample(page, seedSampleSession(sample))

  await expectPart(page, "plan", both(inside("root"), containsAll(...steps)))
  await expectPart(page, "plan-block", both(inside("plan"), containsAll(...steps)))
})

test("契约·::part 队列：运行中排队的消息出现在 queue 面板里", async ({ page }) => {
  const sample = await loadSample("queue")
  // 服务端发到第一轮运行中、队列里有一条待发消息的那一刻
  const frames = sample.frames.findIndex((frame: { event: string }) => frame.event === "chat:end")
  const queued = sample.frames
    .slice(0, frames)
    .filter((frame: { event: string }) => frame.event === "chat:queue:updated")
    .at(-1)
    .data.items.filter((item: { status: string }) => item.status === "pending")
    .map((item: { content: string }) => item.content)
  expect(queued.length).toBeGreaterThan(0)

  await openPage(page)
  await mountSample(page, seedSampleSession(sample, { frames }))

  await expectPart(page, "queue", both(inside("root"), containsAll(...queued)))
})

test("契约·::part 子智能体：agent-loop 显示派出去的任务", async ({ page }) => {
  const sample = await loadSample("subagent")
  const [agent] = toolCalls(sample, "Agent")
  const description: string = JSON.parse(agent.arguments).description
  // 子智能体开始执行、尚未结束的那一刻
  const frames = sample.frames.findIndex((frame: { event: string; data: { events?: Array<{ type: string }> } }) =>
    frame.data.events?.some((event) => event.type === "agent:end"),
  )

  await openPage(page)
  await mountSample(page, seedSampleSession(sample, { frames }))

  await expectPart(page, "agent-loop", both(inside("assistant-turn"), containsAll(description)))
})

test("契约·::part 工具行：失败的工具调用在执行过程里显示为 tool-row", async ({ page }) => {
  const sample = await loadSample("tool-error")
  const plainTools = finalTurns(sample)
    .flatMap((turn) => turn.tool_calls)
    .filter((call) => call.tool_name !== "Agent" && call.tool_name !== "AskUserQuestion")
  expect(plainTools.length).toBeGreaterThan(0)

  await openPage(page)
  await mountSample(page, seedSampleSession(sample))

  await expectPart(page, "tool-row", both(inside("assistant-turn"), (node) => node.text.trim().length > 0))
  expect((await visibleParts(page, "tool-row")).length).toBe(plainTools.length)
})

test("契约·::part 思考：生成中的 thinking 区块展开后是模型的思考内容", async ({ page }) => {
  const sample = await loadSample("thinking")
  const reasoning: string = finalTurns(sample)
    .flatMap((turn) => turn.blocks)
    .find((block: { type: string }) => block.type === "thinking").content
  // 思考已经开始、正文还没出来的那一刻
  const frames = sample.frames.findIndex((frame: { data: { events?: Array<{ type: string }> } }) =>
    frame.data.events?.some((event) => event.type === "llm:content:delta"),
  )

  await openPage(page)
  await mountSample(page, seedSampleSession(sample, { frames }))

  await expectPart(page, "thinking", inside("assistant-turn"))
  await clickInside(page, "thinking")
  await expectPart(page, "thinking", both(inside("assistant-turn"), containsAll(reasoning)))
})

test("契约·::part 出错：运行出错时 error-bar 与消息流里的 error-row 显示错误原因", async ({ page }) => {
  const sample = await loadSample("error-turn")
  const errorFrame = sample.frames.findIndex((frame: { event: string }) => frame.event === "system:error")
  const reason: string = sample.frames[errorFrame].data.message

  await openPage(page)
  const sessionId = seedSampleSession(sample, { frames: errorFrame })
  await mountSample(page, sessionId)
  expect(await visibleParts(page, "error-bar")).toEqual([])

  // 服务端实时推送 system:error
  advanceSampleSession(sessionId, errorFrame + 1)
  await expectPart(page, "error-bar", both(inside("root"), containsAll(reason)))
  await expectPart(page, "error-row", both(inside("messages-content"), containsAll(reason)))
})

test("契约·::part 回放条、记忆引用、本轮小结、MCP 应用卡", async ({ page }) => {
  const sample = await loadSample("text-reply")
  const recaption = "开场白已写好，可直接使用"
  const suggestion = "再写一版更轻松的"
  const memoryPreview = "上次例会开场白偏好简短"
  const plugin = "销售看板"
  // 字段形状按 agent-client 的 McpAppData / ToolUiCard / PostChatFollowup / MemoryRef 类型
  const app = {
    sourceId: "contract-app",
    resourceUri: "ui://sales/chart",
    mimeType: "text/html;profile=mcp-app",
    resourceMeta: { ui: {} },
    toolInput: { region: "华东" },
    toolResult: { content: [] },
  }
  const sessionId = seedSampleSession(sample, {
    sessionInfo: { replay_state: { status: "replay", speed: 1, source_session_id: "contract-source" } },
    mcpApps: { [app.sourceId]: { ...app, html: "<main>销售图表</main>", plugin } },
    // biome-ignore lint/suspicious/noExplicitAny: 样本 turn 是外部 JSON
    patchTurns: (turns: any[]) =>
      turns.map((turn, index) =>
        index === turns.length - 1
          ? {
              ...turn,
              memory_refs: [{ id: 7, content_preview: memoryPreview, skill_name: null }],
              post_chat_followup: {
                assistant_entry_id: turn.turn_id,
                recaption,
                suggestions: [suggestion],
                feedback_eligible: false,
                feedback_scope: "latest_result",
              },
              blocks: [
                ...turn.blocks,
                {
                  type: "tool_ui",
                  tool_call_id: "contract-app-call",
                  content: { target: "inline", height: 240, resourceUri: app.resourceUri, mcpApp: app },
                },
              ],
            }
          : turn,
      ),
  })

  await openPage(page)
  await mountSample(page, sessionId)

  // 回放条：带倍速切换按钮
  await expectPart(page, "replay-bar", inside("root"))
  const speedButtons = await page.evaluate(() => {
    const bar = (window as never as ChatWindow).__chat.shadowRoot?.querySelector('[part~="replay-bar"]')
    return bar?.querySelectorAll("button[aria-pressed]").length ?? 0
  })
  expect(speedButtons).toBeGreaterThan(1)

  await expectPart(page, "memory-refs", inside("assistant-turn"))
  await clickInside(page, "memory-refs")
  await expectPart(page, "memory-refs", both(inside("assistant-turn"), containsAll(memoryPreview)))

  await expectPart(page, "followup", containsAll(recaption, suggestion))
  await expectPart(page, "followup-action", both(inside("followup"), (node) => node.text.trim() === suggestion))

  await expectPart(page, "mcp-app", both(inside("assistant-turn"), containsAll(plugin)))
  const hasFrame = await page.evaluate(
    () =>
      !!(window as never as ChatWindow).__chat.shadowRoot?.querySelector('[part~="mcp-app"] iframe'),
  )
  expect(hasFrame).toBe(true)
})

test("契约·::part 附件与滚动：file-card 是消息里的文件，scroll-bottom 能回到底部", async ({ page }) => {
  await openPage(page)
  await mount(page, {}, "320px")
  const send = (content: unknown) =>
    page.evaluate(async (message) => {
      const w = window as never as ChatWindow
      return (await w.BladeAgent.getChat(w.__chat)).send(message)
    }, content)

  expect(
    await send([
      { type: "text", text: "见附件" },
      { type: "file", name: "报价单.pdf", data: "data:application/pdf;base64,JVBERi0=" },
    ]),
  ).toBe(true)
  await expectPart(page, "file-card", both(inside("user-row"), containsAll("报价单.pdf")))

  // 每条等 mock 的回复收尾（chat:end 在回复出现后 50ms）再发下一条，运行中发送会被拒
  const settle = async (reply: string) => {
    await expect(page.locator("blade-chat").getByText(reply)).toBeVisible({ timeout: 10_000 })
    await page.waitForTimeout(300)
  }
  await settle("echo: [多模态消息]")
  for (let index = 0; index < 4; index++) {
    expect(await send(`第${index}条 ${"很长的内容 ".repeat(80)}`)).toBe(true)
    await settle(`echo: 第${index}条`)
  }
  // 发送后消息会顶到可视区上方，不一定停在底部，所以这里不假设按钮此刻不存在；
  // 往上滚一段后按钮一定出现，点它回到底部后按钮消失。
  const box = await page.locator("blade-chat").boundingBox()
  if (!box) throw new Error("blade-chat 没有尺寸")
  await page.mouse.move(box.x + box.width / 2, box.y + 60)
  await page.mouse.wheel(0, -4000)
  await expectPart(page, "scroll-bottom", inside("messages"))

  // 点一下回到底部，按钮随之消失
  await clickInside(page, "scroll-bottom")
  await expect.poll(async () => (await visibleParts(page, "scroll-bottom")).length).toBe(0)
})

test("契约·::part 断线：连接中断一段时间后出现 banner", async ({ page }) => {
  await openPage(page)
  await mount(page, {})
  expect(await visibleParts(page, "banner")).toEqual([])
  try {
    server.blockSockets()
    // 组件对短暂断线有 3 秒容错，之后才提示
    await expectPart(page, "banner", inside("root"))
  } finally {
    server.unblockSockets()
  }
})
