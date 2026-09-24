import type { Locator, Page } from "@playwright/test"

/** 截图时冻结的「当前时间」：问候语（早上好/夜深了）和相对时间（x 小时前）都依赖它。 */
export const FROZEN_NOW = new Date("2026-09-25T10:00:00+08:00")

export type Variant = "light" | "dark" | "mobile"

export const VARIANTS: Variant[] = ["light", "dark", "mobile"]

export const DESKTOP = { width: 1440, height: 900 }
export const MOBILE = { width: 390, height: 844 }

/**
 * 在页面脚本运行前固定主题与时间。必须在 `page.goto` 之前调用。
 * 主题走内置 Web 自己的 localStorage 键（ui-store 的 `blade-theme`），不改 colorScheme 媒体查询以外的东西。
 */
export async function prepareVariant(page: Page, variant: Variant) {
  await page.setViewportSize(variant === "mobile" ? MOBILE : DESKTOP)
  await page.emulateMedia({ colorScheme: variant === "dark" ? "dark" : "light", reducedMotion: "reduce" })
  const theme = variant === "dark" ? "dark" : "light"
  await page.addInitScript((value) => {
    try {
      localStorage.setItem("blade-theme", value)
    } catch {
      // 忽略
    }
  }, theme)
  // 只固定 Date.now / new Date()，定时器照常走，socket 心跳和请求重试不受影响
  await page.clock.setFixedTime(FROZEN_NOW)
}

/** 注入样式：关动画、过渡和光标闪烁。toHaveScreenshot 自身也会停动画，这里兜住 CSS 过渡。 */
export async function freezeMotion(page: Page) {
  await page.addStyleTag({
    content:
      "*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important;caret-color:transparent!important;scroll-behavior:auto!important}",
  })
}

/**
 * 需要遮罩的区域：服务端版本号、「关于」页的系统信息（依赖版本、主机名）、设置弹窗里的账号数据列表，
 * 随后端版本或账号使用情况变化，和前端无关。遮罩按元素盒子涂色，布局仍参与比对。
 */
export function dynamicMasks(page: Page): Locator[] {
  return [
    page.getByText(/\b2\d{3}\.\d+\.\d+(-[a-z]+\.\d+)?\b/),
    page.getByText(/=== 系统信息 ===/),
    // 设置弹窗里的列表行（API Keys 表）：key 的首尾片段属于账号凭据，「最近使用」随使用变化
    page.getByRole("dialog").locator("tbody"),
  ]
}

/**
 * 遮住侧栏会话列表的整个滚动区：每次 S4 都会新增会话，列表的内容、顺序、选中态都会变。
 *
 * 只在侧栏（`<aside>`）里找：先找到含会话项（可拖拽的 role=button）的侧栏，在侧栏范围内往上找
 * 第一个可滚动的祖先；侧栏里没有滚动祖先时只遮会话项所在的列表元素。遮罩框再和侧栏的盒子取交集，
 * 绝不越出侧栏——否则会一路找到主内容的滚动容器，把页面本身也遮掉。
 * 逐项遮罩不行：被裁掉的项的盒子会盖到侧栏底部的账号行上。没有侧栏（窄屏）时不遮。
 */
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
    // 侧栏内没有滚动祖先：退回到会话项所在的列表元素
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
