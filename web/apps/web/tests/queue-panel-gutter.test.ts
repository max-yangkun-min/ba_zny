import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

/**
 * 队列面板的左右留白必须由 apps/web 自己的样式表提供。
 *
 * 踩过的坑：SDK 包（`@blade-hq/agent-react`）里有一条
 * `.blade-chat-queue { padding: … }`，但 apps/web 只 import `./app.css`，
 * SDK 那张样式表根本没有被加载（只有 dev 的 mcp-apps 页面引用它）。当时只往
 * app.css 里补了变量定义、没补 padding，结果面板在生产里完全没有左右留白，
 * 两侧各比输入框突出 8px —— 开发用的临时页里量不出来，因为它自己 import 了
 * SDK 样式表。
 *
 * 所以这里钉的是「构建进 apps/web 的那份 CSS 里，这条规则自带 padding」。
 */
// 注释里也提到 `.blade-chat-queue`（说明为什么必须自带 padding），先剥掉，
// 否则会匹配到注释里的那个选择器、取到一段无意义的正文。
const appCss = readFileSync(
  resolve(__dirname, "../src/app.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "")

function ruleBody(css: string, selector: string): string | null {
  const start = css.indexOf(`${selector} {`)
  if (start === -1) return null
  const open = css.indexOf("{", start)
  const close = css.indexOf("}", open)
  return open === -1 || close === -1 ? null : css.slice(open + 1, close)
}

describe("队列面板留白", () => {
  it("app.css 自己带 padding，不依赖未加载的 SDK 样式表", () => {
    const body = ruleBody(appCss, ".blade-chat-queue")
    expect(body).not.toBeNull()
    // 变量定义只是"给别的规则用"；真正生效的是 padding 本身，必须在这里。
    expect(body).toContain("--blade-chat-queue-gutter")
    expect(body).toContain("padding-left")
    expect(body).toContain("padding-right")
  })

  it("默认值按内置 Web 输入框的 20px 取值，且可被宿主覆盖", () => {
    // 输入框外层是 px-5（20px = 1.25rem），默认必须跟它一致。
    const body = ruleBody(appCss, ".blade-chat-queue") ?? ""
    expect(body).toContain("--blade-chat-queue-gutter, 1.25rem")
    // 软件工厂把输入框根节点改成 px-10! / px-2!，面板要能跟着变，
    // 所以默认值只能当 fallback，不能写死。
    expect(body).not.toMatch(/padding-(left|right):\s*1\.25rem/)
  })

  it("软件工厂为自己的输入框内边距声明对应的面板留白", () => {
    // 两边对不齐时面板会比输入框窄/宽一圈，正好在接缝上露出来。
    const layout = readFileSync(
      resolve(__dirname, "../src/components/layout/factory-chat-layout.ts"),
      "utf8",
    )
    expect(layout).toContain('chatInputRoot: "px-10!"')
    expect(layout).toContain("[--blade-chat-queue-gutter:2.5rem]")
    expect(layout).toContain("[--blade-chat-queue-gutter:0.5rem]")
  })
})
