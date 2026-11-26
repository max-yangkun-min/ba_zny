// Exercise the bundled editor under the same iframe sandbox used by McpAppFrame.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { readFileSync } = require("node:fs")
const path = require("node:path")
const { createRequire } = require("node:module")
const repo = path.resolve(__dirname, "../..")
const { chromium } = createRequire(path.join(repo, "web/e2e-sdk/package.json"))("@playwright/test")
const plugin = path.join(repo, "builtin/plugins/official-doc-proofread")
const fixture = path.join(__dirname, "dev/style-fixture.docx")
const models = JSON.parse(execFileSync(process.env.PYTHON ? path.resolve(process.env.PYTHON) : "python3", [
  "-c", `
import base64, json, pathlib, server, sys
source = pathlib.Path(sys.argv[1]).read_bytes()
def budget(amount):
    paragraphs = server.read_document(source)
    paragraphs[0]["text"] = f"预算{amount}万元"
    raw = server.write_document(source, paragraphs)
    package = server.ops.Package(raw)
    body = package.root.find(server.W+"body")
    p = server.ET.Element(server.W+"p")
    server.ET.SubElement(server.ET.SubElement(p, server.W+"r"), server.W+"t").text = "abcdef"
    body.insert(len(body)-1, p)
    raw = package.dump()
    paragraphs = server.read_document(raw)
    index = next(i for i, p in enumerate(paragraphs) if p["text"] == "abcdef")
    paragraphs[index]["findings"] = [
        {"id": key, "paragraph": index, "start": start, "end": end, "original": "abcdef"[start:end],
         "suggestion": "XYZ", "action": "replace", "category": "用词", "confidence": "高", "reason": "校对"}
        for key, start, end in [("left", 1, 4), ("right", 3, 5)]
    ]
    return {"document_id": str(amount), "paragraphs": paragraphs, "summary": {},
            "preview": {"size": len(raw), "data": base64.b64encode(raw).decode()}}
print(json.dumps([budget(100), budget(150)]))
`, fixture,
], { cwd: plugin, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }))

async function run() {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<iframe title="校对" sandbox="allow-scripts allow-forms"></iframe>')
    await page.evaluate(({ html, models }) => {
      const iframe = document.querySelector("iframe")
      window.loads = 0
      window.layouts = 0
      window.saves = 0
      window.notifyRevision = revision => iframe.contentWindow.postMessage({
        jsonrpc: "2.0", method: "ui/notifications/tool-input",
        params: { arguments: { file: { name: "通知.docx", path: "通知.docx", revision } } },
      }, "*")
      window.addEventListener("message", ({ source, data }) => {
        if (source !== iframe.contentWindow) return
        const reply = result => source.postMessage({ jsonrpc: "2.0", id: data.id, result }, "*")
        if (data.method === "ui/initialize") reply({})
        if (data.method === "ui/notifications/initialized") window.notifyRevision("initial")
        if (data.method === "ui/notifications/size-changed") window.layouts++
        if (data.method === "tools/call" && data.params.name === "preview_document") {
          window.failedOffset = data.params.arguments.offset
          reply({ isError: true, content: [{ type: "text", text: "读取失败" }] })
          return
        }
        if (data.method === "tools/call" && data.params.name === "save_document") {
          window.saves++
          reply({})
          return
        }
        if (data.method === "tools/call") {
          window.loads++
          const model = models[window.externalBudget ? 1 : 0]
          reply({ structuredContent: window.failChunk
            ? { ...model, preview: { ...model.preview, size: model.preview.size + 1 } }
            : model })
        }
      })
      iframe.srcdoc = html
    }, { html: readFileSync(path.join(plugin, "editor.html"), "utf8"), models })
    const editor = page.frameLocator("iframe")
    const paragraph = editor.locator(".proof-paragraph").first()
    const original = await paragraph.innerText()
    const overlapping = editor.locator(".proof-paragraph").filter({ hasText: "abcdef" })
    for (const [id, text] of [["left", "bcd"], ["right", "de"]]) {
      assert.equal((await overlapping.locator(`mark[data-id="${id}"]`).allTextContents()).join(""), text)
    }
    await editor.locator(".card[data-id=left]").click()
    await editor.locator(".card[data-id=left] [data-resolve=accept]").click()
    assert.equal(await editor.locator(".proof-paragraph").filter({ hasText: "aXYZef" }).count(), 1)
    await paragraph.fill("需要保留的草稿")
    await page.evaluate(() => window.notifyRevision("external"))
    await editor.getByRole("button", { name: "重新加载", exact: true }).click()
    await editor.getByRole("button", { name: "继续编辑" }).click()
    assert.equal(await paragraph.innerText(), "需要保留的草稿")
    assert.equal(await page.evaluate(() => window.loads), 1)
    await editor.getByRole("button", { name: "重新加载", exact: true }).click()
    await editor.getByRole("button", { name: "放弃修改并重新加载" }).click()
    await editor.getByText(original, { exact: true }).first().waitFor()
    assert.equal(await page.evaluate(() => window.loads), 2)
    await page.waitForFunction(() => window.layouts === 2)
    await page.evaluate(() => { window.externalBudget = true; window.failChunk = true; window.notifyRevision("incomplete") })
    await editor.getByText("读取没有成功，请稍后重试").waitFor()
    assert.equal(await page.evaluate(() => window.failedOffset), models[1].preview.size)
    assert.equal(await page.evaluate(() => window.layouts), 2)
    assert.equal(await paragraph.innerText(), "预算100万元")
    assert.equal(await paragraph.getAttribute("contenteditable"), "false")
    assert.equal(await editor.getByRole("button", { name: "保存", exact: true }).isDisabled(), true)
    assert.equal(await editor.getByRole("button", { name: "重新校对" }).isDisabled(), true)
    await editor.getByRole("button", { name: "保存", exact: true }).evaluate(button => button.click())
    assert.equal(await page.evaluate(() => window.saves), 0)
    await page.evaluate(() => { window.failChunk = false })
    await editor.getByRole("button", { name: "重新加载", exact: true }).click()
    await page.waitForFunction(() => window.layouts === 3)
    assert.equal(await paragraph.innerText(), "预算150万元")
    await editor.locator(".card[data-id=right]").click()
    await editor.locator(".card[data-id=right] [data-resolve=accept]").click()
    assert.equal(await editor.locator(".proof-paragraph").filter({ hasText: "abcXYZf" }).count(), 1)
    await paragraph.fill("重试成功后的修改")
    assert.equal(await editor.getByRole("button", { name: "保存", exact: true }).isEnabled(), true)
    console.log("PASS: both overlapping suggestions highlight and apply completely; sandboxed Word editor keeps the draft on cancel and reloads on confirmation; failed external refresh locks old text until the new budget renders")
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
