// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"
import type { Editor } from "@tiptap/react"
import { ComposerCatalogButtons } from "./ComposerCatalogButtons"

const get = vi.hoisted(() => vi.fn())
vi.mock("@/agent/api/client", () => ({ getClient: () => ({ jsonFromInit: get }) }))
vi.mock("@/agent/stores/auth-store", () => ({ useAuthStore: () => "member" }))
vi.mock("./pins", () => ({ usePins: () => ({ order: (items: unknown[]) => items }) }))
vi.mock("@blade-hq/ui/composites/popover", async () => {
  const { createContext, useContext } = await import("react")
  const State = createContext({ open: false, onOpenChange: (_value: boolean) => {} })
  return {
    Popover: ({ children, ...value }: React.PropsWithChildren<React.ContextType<typeof State>>) =>
      <State.Provider value={value}>{children}</State.Provider>,
    PopoverTrigger: ({ children }: React.PropsWithChildren) => {
      const state = useContext(State)
      return <div onClick={() => state.onOpenChange(true)}>{children}</div>
    },
    PopoverContent: ({ children }: React.PropsWithChildren) => useContext(State).open ? children : null,
  }
})

it.each(["技能", "知识库"])("%s加载失败可以手动重试，成功空列表才显示空状态", async (label) => {
  get.mockReset()
  if (label === "技能") get.mockResolvedValueOnce({ ok: false, skills: [] })
  else get.mockRejectedValueOnce(new Error("network"))
  get.mockResolvedValueOnce([])
  const client = new QueryClient()
  const container = document.createElement("div")
  const root = createRoot(container)
  const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const click = async (text: string) => {
    await act(async () => {
      const button = [...container.querySelectorAll("button")].find(el => el.textContent === text)
      expect(button).toBeDefined()
      button!.click()
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  }
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ComposerCatalogButtons editor={{} as Editor} />
    </QueryClientProvider>))
    await click(label)
    expect(container.textContent).toContain(label + "列表暂时没有加载出来")
    expect(container.textContent).not.toContain("当前没有可使用的")
    await click("重试")
    expect(get).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain("当前没有可使用的" + label)
    expect(container.querySelector("[role=alert]")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    client.clear()
    globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
