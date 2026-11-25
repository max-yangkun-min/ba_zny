// @vitest-environment jsdom
import { parseFrontmatter } from "@agent/collab-editor"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { apiFetch } from "@/agent"
import { useEditorStore } from "@/stores/editor-store"
import { TextEditor } from "./TextEditor"

const state = vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  return { files: {} as Record<string, string> }
})
vi.mock("@/agent", () => ({
  apiFetch: vi.fn(async () => ({})),
  getCodeLanguageFromFilename: () => null,
  useHighlightedCodeHtml: () => ({ highlightedHtml: null }),
}))
vi.mock("@/lib/session-file-query", () => ({
  fetchSessionFileText: vi.fn(async (_sid: string, path: string) => state.files[path]),
  setSessionFileText: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

const SKILL_MD = "---\nname: 标题生成\ndescription: >\n  根据摘要起 3 个标题，\n  每个不超过 20 字。\n---\n\n## 何时使用\n\n起标题时。\n"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  state.files = { "skill_data/SKILL.md": SKILL_MD }
  useEditorStore.setState({ openedFiles: {}, activeFile: null })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TextEditor sessionId="s1" defaultFilePath="skill_data/SKILL.md" />
      </QueryClientProvider>,
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it("parses skill frontmatter, including folded blocks and quotes", () => {
  expect(parseFrontmatter(SKILL_MD.slice(0, SKILL_MD.indexOf("\n---") + 4))).toEqual({
    name: "标题生成",
    description: "根据摘要起 3 个标题， 每个不超过 20 字。",
  })
  expect(parseFrontmatter("---\nname: \"a: b\"\n---")).toEqual({ name: "a: b" })
  expect(parseFrontmatter("---\n- just a list\n---")).toBeNull()
})

it("keeps file tabs, mode switch and save on one row and shows the skill header as a card", async () => {
  await vi.waitFor(() => expect(container.textContent).toContain("何时使用"))
  const tab = container.querySelector('[role="tab"]') as HTMLElement
  expect(tab.title).toBe("skill_data/SKILL.md")
  expect(tab.querySelector('button[aria-label="关闭文件"]')).toBeNull()
  const row = tab.parentElement as HTMLElement
  expect(row.querySelector('button[aria-label="预览"]')).not.toBeNull()
  expect([...row.querySelectorAll("button")].some((b) => b.textContent?.includes("保存"))).toBe(true)
  // 路径不再单独占行，YAML 原文不再露出
  expect(container.textContent).not.toContain("skill_data/SKILL.md")
  expect(container.textContent).not.toContain("description:")
  expect(container.textContent).toContain("标题生成")
  expect(container.textContent).toContain("每个不超过 20 字。")

  // 只有预览和编辑；编辑就是源码文本框，不走会改写 Markdown 的所见即所得
  const modes = [...row.querySelectorAll("button[aria-pressed]")].map((b) => b.getAttribute("aria-label"))
  expect(modes).toEqual(["预览", "编辑"])
  act(() => (row.querySelector('button[aria-label="编辑"]') as HTMLButtonElement).click())
  expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(SKILL_MD)
})

it("shows the server's reason when saving a file fails", async () => {
  vi.mocked(apiFetch).mockRejectedValueOnce(new Error("工作区为只读"))
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    await vi.waitFor(() => expect(container.querySelector('[role="tab"]')).not.toBeNull())
    act(() => useEditorStore.getState().updateContent("s1", "skill_data/SKILL.md", "更新后的内容"))
    const save = container.querySelector<HTMLButtonElement>('button[title="保存（⌘S）"]')!
    await act(async () => save.click())
    expect(toast.error).toHaveBeenCalledWith("保存失败", { description: "工作区为只读" })
  } finally {
    log.mockRestore()
  }
})
