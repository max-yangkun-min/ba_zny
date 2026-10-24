import { readFileSync } from "node:fs"
import { expect, test, type Page } from "@playwright/test"

// Exercise the actual CLI asset, including the JS used by the mirrored browser.
const source = readFileSync(new URL("../../../builtin/clis/chrome-cli/chrome", import.meta.url), "utf8")
const match = source.match(/_SELECT_SHIM_JS = r"""([\s\S]*?)"""/)
if (!match) throw new Error("Chrome CLI select shim is missing")
const shim = match[1]

async function fixture(page: Page, mode: "plain" | "modal" | "transformed" = "modal") {
  const fields = `<select id="choice"><option value="new">新客户</option><option value="same">重复A</option><option value="same">跟进中</option><optgroup label="禁用分组" disabled><option value="blocked">不可选</option></optgroup></select><textarea>弹窗内的其他表单字段</textarea>`
  const transform = mode === "transformed" ? "dialog{position:fixed;left:50%;top:50%;right:auto;bottom:auto;margin:0;transform:translate(-50%,-50%);height:90px;overflow:hidden}" : ""
  await page.setContent(`<style>select{width:240px;height:32px}textarea{display:block;width:100%;height:220px}dialog{width:420px;padding:24px}${transform}</style>${mode === "plain" ? `<main>${fields}</main>` : `<dialog>${fields}</dialog>`}`)
  await page.evaluate(() => {
    document.body.dataset.inputs = "0"
    document.body.dataset.changes = "0"
    for (const [event, key] of [["input", "inputs"], ["change", "changes"]]) {
      document.querySelector("select")!.addEventListener(event, () => {
        document.body.dataset[key] = String(Number(document.body.dataset[key]) + 1)
      })
    }
    document.querySelector("dialog")?.showModal()
  })
  await page.evaluate(shim)
}

for (const mode of ["plain", "modal", "transformed"] as const) {
  test(`Chrome select ${mode}: pointer selects the correct duplicate-value option`, async ({ page }) => {
    await fixture(page, mode)
    await page.locator("#choice").click()
    await page.locator(".__blade-select-option").getByText("跟进中", { exact: true }).click({ timeout: 1500 })
    expect(await page.locator("#choice").evaluate((el: HTMLSelectElement) => el.selectedIndex)).toBe(2)
    await expect(page.locator("body")).toHaveAttribute("data-inputs", "1")
    await expect(page.locator("body")).toHaveAttribute("data-changes", "1")
    await expect(page.locator(".__blade-select-popup")).toHaveCount(0)
  })
}

test("Chrome select modal: disabled optgroup stays disabled", async ({ page }) => {
  await fixture(page)
  await page.locator("#choice").click()
  await page.locator(".__blade-select-option").getByText("不可选", { exact: true }).click({ timeout: 1500 })
  await expect(page.locator("#choice")).toHaveValue("new")
  await expect(page.locator("body")).toHaveAttribute("data-changes", "0")
  await page.locator(".__blade-select-option").getByText("跟进中", { exact: true }).click({ timeout: 1500 })
  await expect(page.locator("body")).toHaveAttribute("data-changes", "1")
})

test("Chrome select modal: change opens a real new tab", async ({ page }) => {
  await fixture(page)
  await page.evaluate(() => document.querySelector("select")!.addEventListener("change", () => window.open("about:blank#selected")))
  await page.locator("#choice").click()
  const opened = page.waitForEvent("popup")
  await page.locator(".__blade-select-option").getByText("跟进中", { exact: true }).click({ timeout: 1500 })
  const popup = await opened
  await expect(popup).toHaveURL("about:blank#selected")
  await popup.close()
})

test("Chrome select modal: mirror screencast contains the selected option", async ({ page }) => {
  await fixture(page)
  const cdp = await page.context().newCDPSession(page)
  let latest: string | undefined
  cdp.on("Page.screencastFrame", frame => {
    latest = frame.data
    void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {})
  })
  try {
    await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 })
    await page.locator("#choice").click()
    const bounds = await page.locator(".__blade-select-option").first().boundingBox()
    expect(bounds).not.toBeNull()
    await expect.poll(async () => {
      if (!latest || !bounds) return false
      return page.evaluate(async ({ data, x, y }) => {
        const blob = await (await fetch(`data:image/png;base64,${data}`)).blob()
        const bitmap = await createImageBitmap(blob)
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext("2d")!
        ctx.drawImage(bitmap, 0, 0)
        const rgb = ctx.getImageData(Math.floor(x * bitmap.width / innerWidth), Math.floor(y * bitmap.height / innerHeight), 1, 1).data
        bitmap.close()
        return rgb[0] < 20 && rgb[1] > 70 && rgb[1] < 120 && rgb[2] > 170
      }, { data: latest, x: bounds.x + 4, y: bounds.y + 3 })
    }, { timeout: 5000 }).toBe(true)
  } finally {
    await cdp.send("Page.stopScreencast")
    await cdp.detach()
  }
})
