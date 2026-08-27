// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
})
import { FileTagList, FileTagTooltip } from "./FileTree"

let container: HTMLDivElement
let root: Root

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

function render(tags: string[]) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root.render(<FileTagList tags={tags} />),
  )
}

describe("FileTagList", () => {
  it("shows user-upload tags with a native title", () => {
    render(["用户上传"])
    const tag = container.querySelector('[aria-label="文件标签：用户上传"]')
    expect(tag).not.toBeNull()
    expect(tag?.getAttribute("title")).toBe("用户上传")
  })

  it("hides only AI-generated tags", () => {
    render(["AI 生成"])
    expect(container.querySelector('[aria-label^="文件标签"]')).toBeNull()
  })

  it("adds a native title when wrapping a row", () => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root.render(
        <FileTagTooltip tags={["用户上传"]}>
          <button type="button">文件</button>
        </FileTagTooltip>,
      ),
    )
    expect(container.querySelector("button")?.getAttribute("title")).toBe("用户上传")
  })
})
