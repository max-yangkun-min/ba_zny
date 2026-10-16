import { cp, mkdir, mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, type Page, test } from "@playwright/test"
import { packageRoot } from "../lib/env"
import { freezeMotion, prepareVariant, VARIANTS, waitFonts } from "../lib/stabilize"
// @ts-expect-error 纯 JS 模块
import { startMockServer } from "../../e2e-sdk/mock-server.mjs"


const webRoot = join(packageRoot, "..")
const embedArtifact = join(webRoot, "apps", "web", "public", "sdk", "blade-agent.js")
const styleArtifact = join(webRoot, "packages", "agent-react", "src", "style.full.css")
const fixture = join(webRoot, "e2e-sdk", "fixtures", "static.html")
let server: { close: () => Promise<unknown> }
let origin = ""

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, () => {
      const address = probe.address()
      const port = typeof address === "object" && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

test.beforeAll(async () => {
  const staticDir = await mkdtemp(join(tmpdir(), "blade-embed-baseline-"))
  await mkdir(join(staticDir, "sdk"), { recursive: true })
  await cp(embedArtifact, join(staticDir, "sdk", "blade-agent.js"))
  await cp(styleArtifact, join(staticDir, "sdk", "style.full.css"))
  await cp(fixture, join(staticDir, "static.html"))
  const port = await freePort()
  origin = `http://localhost:${port}`
  server = await startMockServer({ port, staticDir })
})

test.afterAll(async () => {
  await server?.close()
})

async function openEmbed(page: Page) {
  await page.addInitScript(
    ([key]) => localStorage.setItem(key, "mock-pat-token"),
    [`blade-sdk-token:${origin}`],
  )
  await page.goto(`${origin}/static.html`)
  await page.waitForFunction(() => (window as never as { __chatReady?: string }).__chatReady, null, {
    timeout: 15_000,
  })
}

for (const variant of VARIANTS) {
  test(`<blade-chat> 示例页 ${variant}`, async ({ page }) => {
    await prepareVariant(page, variant)
    await openEmbed(page)
    const chat = page.locator("blade-chat").first()
    if (variant === "dark") {
      await chat.evaluate((el) => el.setAttribute("theme", "dark"))
    }
    const input = chat.locator("textarea")
    await input.fill("你好")
    await input.press("Enter")
    await expect(chat.getByText("echo: 你好")).toBeVisible({ timeout: 10_000 })
    await page.waitForLoadState("networkidle")
    await waitFonts(page)
    await freezeMotion(page)
    await expect(page).toHaveScreenshot(`embed-${variant}.png`, { timeout: 15_000 })
  })
}
