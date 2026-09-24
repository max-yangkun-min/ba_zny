/**
 * <blade-chat> 挂载式渲染器（#3061）：宿主在元素上设置 `renderers`，SDK 为区块提供 DOM 节点
 * 与数据，由宿主自己挂载内容。新增能力，不属于 contract*.spec.ts 的冻结契约；不设置时的
 * 行为由那几份门禁保证不变。
 */
import { expect, test, type Page } from "@playwright/test"
import { cp, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error 纯 JS 模块
import { MOCK_TOKEN, seedSampleSession, startMockServer } from "../mock-server.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, "..", "fixtures")
const embedArtifact = join(here, "..", "..", "apps", "web", "public", "sdk", "blade-agent.js")
const samplesDir = join(
  here, "..", "..", "packages", "agent-client", "tests", "fixtures", "chat-consistency", "samples",
)

const PORT = 8691
const origin = `http://localhost:${PORT}`
let server: { close: () => Promise<unknown> }

test.beforeAll(async () => {
  await mkdir(join(fixtures, "sdk"), { recursive: true })
  await cp(embedArtifact, join(fixtures, "sdk", "blade-agent.js"))
  server = await startMockServer({ port: PORT, staticDir: fixtures })
})

test.afterAll(async () => {
  await server?.close()
})

type MountWindow = Window & {
  __chat: HTMLElement & { __ready: unknown[]; renderers: unknown }
  __mounted: string[]
  __destroyed: number
  mountChat: (attrs?: Record<string, string>) => HTMLElement & { renderers: unknown }
}

async function openWithRenderers(page: Page, sessionId: string, toolName: string) {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`blade-sdk-token:${origin}`, MOCK_TOKEN as string] as const,
  )
  await page.goto(`${origin}/contract.html`)
  await page.addStyleTag({ content: ".host-card { color: rgb(1, 2, 3); display: block; }" })
  await page.evaluate(
    ([url, id, name]) => {
      const w = window as never as MountWindow
      w.__mounted = []
      w.__destroyed = 0
      const el = w.mountChat({ "base-url": url, "session-id": id })
      el.renderers = {
        toolCall: {
          match: ({ toolCall }: { toolCall: { name: string } }) => toolCall.name === name,
          mount(target: HTMLElement, { toolCall }: { toolCall: { name: string } }) {
            const card = document.createElement("div")
            card.className = "host-card"
            card.textContent = `宿主卡片：${toolCall.name}`
            target.appendChild(card)
            w.__mounted.push(toolCall.name)
            return { update() {}, destroy: () => { w.__destroyed += 1 } }
          },
        },
      }
    },
    [origin, sessionId, toolName] as const,
  )
  await page.waitForFunction(() => (window as never as MountWindow).__chat.__ready.length > 0, null, {
    timeout: 15_000,
  })
}

test("挂载式渲染器：命中的工具卡换成宿主内容，宿主样式生效，卸载时清理", async ({ page }) => {
  const sample = JSON.parse(await readFile(join(samplesDir, "tool-error.json"), "utf8"))
  // biome-ignore lint/suspicious/noExplicitAny: 样本是外部 JSON
  const calls: any[] = sample.history.snapshots.at(-1).response.turns.flatMap((turn: any) => turn.tool_calls)
  const target = calls.find((call) => call.tool_name !== "Agent" && call.tool_name !== "AskUserQuestion")
  const expected = calls.filter((call) => call.tool_name === target.tool_name).length

  await openWithRenderers(page, seedSampleSession(sample), target.tool_name)

  const card = page.locator("blade-chat .host-card").first()
  await expect(card).toBeVisible({ timeout: 10_000 })
  await expect(card).toHaveText(`宿主卡片：${target.tool_name}`)
  // 挂载节点在元素的 light DOM 里，页面样式直接作用于它
  await expect(card).toHaveCSS("color", "rgb(1, 2, 3)")
  await expect(page.locator("blade-chat .host-card")).toHaveCount(expected)

  await page.evaluate(() => (window as never as MountWindow).__chat.remove())
  await expect.poll(() => page.evaluate(() => (window as never as MountWindow).__destroyed)).toBe(expected)
})
