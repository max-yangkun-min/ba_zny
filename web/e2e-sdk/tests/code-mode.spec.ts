import { expect, test, type Page } from "@playwright/test"
import { cp, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error Protocol fixture transport has no declaration file.
import { MOCK_TOKEN, advanceSampleSession, seedSampleSession, startMockServer } from "../mock-server.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const fixtures = join(root, "fixtures")
const origin = "http://localhost:8697"
let server: { close(): Promise<unknown> }

// The engine and real Python MCP are tested separately by Go acceptance.
// This fixture checks the actual built renderer's stream/history contract.
const output = JSON.stringify({
  status: "completed", outputs: [{ analyzed: 10000, selected: 100 }],
  calls: [{ id: "1", tool: "session:market/daily", status: "completed", duration_ms: 41, audit: ".blade/code-mode/test/1.json" }],
})

function programSample(value: unknown, resultOutput = output): unknown {
  if (Array.isArray(value)) return value.map(item => programSample(item, resultOutput))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, programSample(item, resultOutput)]))
  if (typeof value !== "string") return value
  if (value === "Bash") return "code_mode_run"
  if (value === "bash:Bash") return "code:run"
  // Exercise the shared SDK fallback instead of manufacturing a display label.
  if (value === "执行命令") return ""
  if (value.includes('"command"')) {
    const parsed = JSON.parse(value)
    return "exit_code" in parsed ? resultOutput : JSON.stringify({ code: "const data = await ba.lazytools.session_market.daily({}); text({analyzed:data.bars.length});" })
  }
  return value
}

test.beforeAll(async () => {
  await mkdir(join(fixtures, "sdk"), { recursive: true })
  await cp(join(root, "../apps/web/public/sdk/blade-agent.js"), join(fixtures, "sdk/blade-agent.js"))
  server = await startMockServer({ port: 8697, staticDir: fixtures })
})
test.afterAll(async () => { await server?.close() })

async function mount(page: Page, sessionId: string) {
  await page.goto(`${origin}/contract.html`)
  await page.evaluate(([url, id]) => {
    const host = window as unknown as { mountChat(attrs: Record<string, string>): void }
    host.mountChat({ "base-url": url, "session-id": id })
  }, [origin, sessionId])
  await expect(page.locator("blade-chat textarea")).toBeVisible()
}

for (const [label, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]] as const) {
  test(`Code Mode ${label}: streamed result and refreshed history use the same tool output`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await page.addInitScript(([key, token]) => localStorage.setItem(key, token), [`blade-sdk-token:${origin}`, MOCK_TOKEN])
    const sample = programSample(JSON.parse(await readFile(join(root, "../packages/agent-client/tests/fixtures/chat-consistency/samples/tool-success.json"), "utf8"))) as { session_id: string; frames: unknown[] }
    sample.session_id = `code-mode-${label}`
    // Rewrite the source session ID in events as well as in the root object.
    const normalized = JSON.parse(JSON.stringify(sample).replaceAll("fx-tool-success", sample.session_id))
    seedSampleSession(normalized, { frames: 0 })
    await mount(page, sample.session_id)
    advanceSampleSession(sample.session_id, 2)
    const row = page.locator('blade-chat [part~="tool-row"]').first()
    await expect(row).toContainText("执行程序")
    advanceSampleSession(sample.session_id, normalized.frames.length)
    await expect(page.locator("blade-chat")).toContainText("工作区里有两份报表")
    await expect(page.locator("blade-chat").getByRole("button", { name: "收起执行过程" })).toHaveAttribute("aria-expanded", "true")
    await row.locator("button[aria-expanded]").first().click()
    await expect(row).toContainText("analyzed")
    await expect(row).toContainText("10000")
    await expect(row).toContainText(".blade/code-mode/test/1.json")
    await page.reload()
    await page.evaluate(([url, id]) => {
      (window as unknown as { mountChat(attrs: Record<string, string>): void }).mountChat({ "base-url": url, "session-id": id })
    }, [origin, sample.session_id])
    await expect(page.locator("blade-chat").getByRole("button", { name: "收起执行过程" })).toHaveAttribute("aria-expanded", "true")
    await expect(row).toContainText("执行程序")
    await row.locator("button[aria-expanded]").first().click()
    await expect(row).toContainText("10000")
    await expect(row).toContainText(".blade/code-mode/test/1.json")
  })
}

test("Code Mode running card sends stop for its own session", async ({ page, request }) => {
  await page.addInitScript(([key, token]) => localStorage.setItem(key, token), [`blade-sdk-token:${origin}`, MOCK_TOKEN])
  const sample = programSample(JSON.parse(await readFile(join(root, "../packages/agent-client/tests/fixtures/chat-consistency/samples/tool-success.json"), "utf8")))
  const normalized = JSON.parse(JSON.stringify(sample).replaceAll("fx-tool-success", "code-mode-stop"))
  seedSampleSession(normalized, { frames: 2 })
  await mount(page, "code-mode-stop")
  await expect(page.locator('blade-chat [part~="tool-row"]')).toContainText("执行程序")
  await page.locator("blade-chat").getByRole("button", { name: /停止(生成|回复)/ }).click()
  await expect.poll(async () => {
    const response = await request.get(`${origin}/__mock/socket-events`)
    return (await response.json()).some((event: { event: string; session_id: string }) => event.event === "chat:stop" && event.session_id === "code-mode-stop")
  }).toBe(true)
})

test("confirmed cancellation keeps completed actions and audit references in stream and history", async ({page}) => {
  await page.addInitScript(([key, token]) => localStorage.setItem(key, token), [`blade-sdk-token:${origin}`, MOCK_TOKEN])
  const canceled = JSON.stringify({status:"interrupted",outputs:[{saved:true}],calls:[
    {id:"1",tool:"platform:files/writeFile",status:"completed",audit:".blade/code-mode/stop/1.json"},
    {id:"2",tool:"skill:example/wait",status:"interrupted",audit:".blade/code-mode/stop/2.json"},
  ]})
  const sample=programSample(JSON.parse(await readFile(join(root,"../packages/agent-client/tests/fixtures/chat-consistency/samples/tool-success.json"),"utf8")),canceled)
  const normalized=JSON.parse(JSON.stringify(sample).replaceAll("fx-tool-success","code-mode-canceled"))
  const markCanceled=(value:unknown):void=>{
    if(!value||typeof value!=="object")return
    const record = value as Record<string, unknown>
    if(record.type==="tool:result:done" && record.payload && typeof record.payload === "object") {
      (record.payload as Record<string, unknown>).is_error = true
    }
    if(record.role==="tool")record._error=true
    if(record.status==="completed")record.status="interrupted"
    for(const item of Object.values(value))markCanceled(item)
  }
  markCanceled(normalized)
  seedSampleSession(normalized,{frames:0})
  await mount(page,"code-mode-canceled")
  advanceSampleSession("code-mode-canceled",normalized.frames.length)
  async function inspect(){
    await expect(page.locator("blade-chat").getByRole("button",{name:"收起执行过程"})).toHaveAttribute("aria-expanded","true")
    const row=page.locator('blade-chat [part~="tool-row"]').first()
    await expect(row).toContainText("执行程序")
    const toggle=row.locator("button[aria-expanded]").first()
    if(await toggle.getAttribute("aria-expanded")==="false")await toggle.click()
    await expect(row).toContainText("interrupted")
    await expect(row).toContainText(".blade/code-mode/stop/1.json")
    await expect(row).toContainText(".blade/code-mode/stop/2.json")
    await expect(row).toContainText("saved")
  }
  await inspect()
  await page.reload()
  await mount(page,"code-mode-canceled")
  await inspect()
})
