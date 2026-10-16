// @vitest-environment jsdom

import { BookOpen, LayoutGrid, Sparkles, Store } from "lucide-react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NavStoreGroup, ResolvedNavTab } from "@/lib/nav-tabs"


const navigate = vi.hoisted(() => vi.fn())
const locationRef = vi.hoisted(() => ({ value: "/chat" }))

vi.mock("wouter", () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useLocation: () => [locationRef.value, navigate],
}))

import { StoreNavGroup } from "./StoreNavGroup"

function tab(
  id: string,
  name: string,
  href: string,
  Icon: ResolvedNavTab["Icon"],
  openMode: ResolvedNavTab["openMode"] = "panel",
): ResolvedNavTab {
  return { id, name, Icon, href, matchPaths: [href], openMode, kind: "builtin" }
}

const group: NavStoreGroup = {
  kind: "store",
  id: "store",
  name: "商店",
  Icon: Store,
  tabs: [
    tab("skills", "技能", "/skills", Sparkles),
    tab("documents", "资料", "/documents", BookOpen),
    tab("apps", "应用市场", "/app-market", LayoutGrid),
  ],
}

let root: Root | null = null
let host: HTMLDivElement | null = null

function trigger(): HTMLButtonElement {
  const button = host?.querySelector("button")
  if (!button) throw new Error("分组行没渲染出来")
  return button
}

function isOpen(): boolean {
  return trigger().getAttribute("aria-expanded") === "true"
}

function content(): HTMLElement | null {
  return document.body.querySelector('[data-slot="popover-content"]')
}

function links(): HTMLAnchorElement[] {
  return Array.from(content()?.querySelectorAll<HTMLAnchorElement>("a") ?? [])
}

/** Radix 的指针处理只在 pointerType === "mouse" 时动手，而 jsdom 造不出带
 *  pointerType 的 PointerEvent，所以手动补上，否则测不到真正那条路径。 */
function pointerEvent(type: string): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "pointerType", { value: "mouse" })
  return event
}

async function hover(element: Element, type: "mouseover" | "mouseout") {
  await act(async () => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
  })
}

async function pointer(element: Element, type: string) {
  await act(async () => {
    element.dispatchEvent(pointerEvent(type))
  })
}

async function click(element: Element, detail = 1) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }))
  })
}

async function pressKey(key: string, target?: EventTarget) {
  const node = target ?? document.activeElement ?? document
  await act(async () => {
    node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
  })
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function withFakeClock(run: () => Promise<void>) {
  vi.useFakeTimers()
  try {
    await run()
  } finally {
    vi.useRealTimers()
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function focusProbeInput(): HTMLInputElement {
  const input = document.createElement("input")
  document.body.append(input)
  input.focus()
  return input
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  // jsdom 不支持真导航，点链接会打一条 Not implemented 噪音。挂在 window 上拦：
  // React 的处理器在根容器上、先于 window，组件自己的处理不受影响。
  window.addEventListener("click", preventNavigation, false)
  locationRef.value = "/chat"
  navigate.mockClear()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

function preventNavigation(event: Event) {
  event.preventDefault()
}

afterEach(() => {
  window.removeEventListener("click", preventNavigation, false)
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
  vi.restoreAllMocks()
})

function render(variant: "rail" | "expanded" = "expanded") {
  act(() => {
    root?.render(<StoreNavGroup group={group} variant={variant} triggerClassName="flex" />)
  })
}

describe("StoreNavGroup", () => {
  it("默认收起：分组行只有「商店」，三个页签都不在页面上", () => {
    render()

    expect(trigger().textContent).toContain("商店")
    expect(isOpen()).toBe(false)
    expect(content()).toBeNull()
    expect(document.body.textContent).not.toContain("技能")
  })

  it("鼠标移上去自动展开，里面是收进去的三个页签", async () => {
    render()
    await hover(trigger(), "mouseover")

    expect(isOpen()).toBe(true)
    expect(links().map((link) => link.textContent?.trim())).toEqual([
      "技能",
      "资料",
      "应用市场",
    ])
  })

  it("悬停展开不抢焦点：指针停在触发行上、挪到菜单里的链接上，焦点都留在输入框", async () => {
    render()
    const input = focusProbeInput()

    await hover(trigger(), "mouseover")
    expect(document.activeElement).toBe(input)

    await pointer(links()[0], "pointermove")
    await pointer(links()[0], "pointerleave")

    expect(document.activeElement).toBe(input)
    input.remove()
  })

  it("指针从分组行移进菜单时不收起（中间那段空白不算离开）", async () => {
    render()

    await withFakeClock(async () => {
      await hover(trigger(), "mouseover")
      await hover(trigger(), "mouseout")
      await hover(content()!, "mouseover")
      await advance(200)
    })

    expect(isOpen()).toBe(true)
  })

  it("鼠标移开一小会儿后自动收起", async () => {
    render()

    await withFakeClock(async () => {
      await hover(trigger(), "mouseover")
      expect(isOpen()).toBe(true)

      await hover(trigger(), "mouseout")
      await advance(200)
    })

    expect(isOpen()).toBe(false)
  })

  it("键盘打开：焦点送进菜单，Tab 能接着走", async () => {
    render()
    await click(trigger(), 0)

    expect(isOpen()).toBe(true)
    expect(content()!.contains(document.activeElement)).toBe(true)
  })

  it("键盘选中条目后收起菜单，焦点回到分组行", async () => {
    render()
    await click(trigger(), 0)
    const first = links()[0]

    await act(async () => {
      first.focus()
      first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    })
    await settle()

    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger())
  })

  it("Escape：收起菜单并把焦点还给分组行", async () => {
    render()
    await click(trigger(), 0)
    expect(content()!.contains(document.activeElement)).toBe(true)

    await pressKey("Escape")
    await settle()

    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger())
  })

  it("悬停开的那次被外部点掉时不动焦点（焦点留在用户点的地方）", async () => {
    render()
    const elsewhere = document.createElement("button")
    document.body.append(elsewhere)
    const input = focusProbeInput()

    await hover(trigger(), "mouseover")
    await act(async () => {
      elsewhere.dispatchEvent(pointerEvent("pointerdown"))
    })
    await settle()

    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(input)
    elsewhere.remove()
    input.remove()
  })

  it("点触发行本身不会被当成外部点击：悬停展开时点一下不会立刻关掉", async () => {
    render()
    await hover(trigger(), "mouseover")

    await act(async () => {
      trigger().dispatchEvent(pointerEvent("pointerdown"))
    })
    await click(trigger())
    expect(isOpen()).toBe(true)

    await click(trigger())
    expect(isOpen()).toBe(false)
  })

  it("菜单里的页签按 open_mode 分流，当前所在的那一项带 aria-current", async () => {
    locationRef.value = "/documents"
    const windowed: NavStoreGroup = {
      ...group,
      tabs: [
        tab("skills", "技能", "/skills", Sparkles),
        tab("factory", "软件工厂", "/projects", Sparkles, "window"),
        tab("documents", "资料", "/documents", BookOpen),
      ],
    }
    act(() => {
      root?.render(<StoreNavGroup group={windowed} variant="expanded" triggerClassName="flex" />)
    })
    await hover(trigger(), "mouseover")

    expect(
      links().map((link) => ({
        href: link.getAttribute("href"),
        target: link.getAttribute("target"),
        current: link.getAttribute("aria-current"),
      })),
    ).toEqual([
      { href: "/skills", target: null, current: null },
      { href: "/projects", target: "_blank", current: null },
      { href: "/documents", target: null, current: "page" },
    ])
  })

  it("点条目后菜单自己收起", async () => {
    render()
    await hover(trigger(), "mouseover")
    expect(isOpen()).toBe(true)

    await click(links()[0], 0)

    expect(isOpen()).toBe(false)
  })

  it("rail 上悬停不展开（那份悬停是悬浮展开整条侧栏的），点击能开、再点能关", async () => {
    render("rail")
    await hover(trigger(), "mouseover")
    expect(isOpen()).toBe(false)

    await click(trigger(), 1)
    expect(isOpen()).toBe(true)
    expect(links()).toHaveLength(3)

    await click(trigger(), 1)
    expect(isOpen()).toBe(false)
  })
})
