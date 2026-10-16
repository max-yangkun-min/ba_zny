import type { Locator, Page } from "@playwright/test"

export const FROZEN_NOW = new Date("2026-09-25T10:00:00+08:00")

export type Variant = "light" | "dark" | "mobile"

export const VARIANTS: Variant[] = ["light", "dark", "mobile"]

export const DESKTOP = { width: 1440, height: 900 }
export const MOBILE = { width: 390, height: 844 }

export async function prepareVariant(page: Page, variant: Variant) {
  await page.setViewportSize(variant === "mobile" ? MOBILE : DESKTOP)
  await page.emulateMedia({ colorScheme: variant === "dark" ? "dark" : "light", reducedMotion: "reduce" })
  const theme = variant === "dark" ? "dark" : "light"
  await page.addInitScript((value) => {
    try {
      localStorage.setItem("blade-theme", value)
    } catch {
    }
  }, theme)
  await page.clock.setFixedTime(FROZEN_NOW)
}

export async function freezeMotion(page: Page) {
  await page.addStyleTag({
    content:
      "*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important;caret-color:transparent!important;scroll-behavior:auto!important}",
  })
}

export function dynamicMasks(page: Page): Locator[] {
  return [
    page.getByText(/\b2\d{3}\.\d+\.\d+(-[a-z]+\.\d+)?\b/),
    page.getByText(/=== 系统信息 ===/),
    page.getByRole("dialog").locator("tbody"),
  ]
}

export async function maskSessionList(page: Page) {
  await page.evaluate(() => {
    document.getElementById("__baseline_session_mask")?.remove()
    const item = [...document.querySelectorAll('aside [role="button"][draggable="true"]')][0]
    const aside = item?.closest("aside")
    if (!item || !aside) return
    let box: Element | null = item.parentElement
    while (box && box !== aside) {
      const overflowY = getComputedStyle(box).overflowY
      if (overflowY === "auto" || overflowY === "scroll") break
      box = box.parentElement
    }
    if (!box || box === aside) box = item.parentElement
    if (!box) return
    const rect = box.getBoundingClientRect()
    const limit = aside.getBoundingClientRect()
    const left = Math.max(rect.left, limit.left)
    const top = Math.max(rect.top, limit.top)
    const right = Math.min(rect.right, limit.right)
    const bottom = Math.min(rect.bottom, limit.bottom)
    if (right <= left || bottom <= top) return
    const mask = document.createElement("div")
    mask.id = "__baseline_session_mask"
    Object.assign(mask.style, {
      position: "fixed",
      left: `${left}px`,
      top: `${top}px`,
      width: `${right - left}px`,
      height: `${bottom - top}px`,
      background: "#ff00ff",
      zIndex: "2147483647",
      pointerEvents: "none",
    })
    document.body.appendChild(mask)
  })
}

export async function waitFonts(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready
  })
}
