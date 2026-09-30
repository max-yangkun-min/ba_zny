// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "@blade-hq/agent-react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import * as sessionsApi from "../../api/sessions"
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel"

vi.mock("../../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api/client")>(),
  getAuthedUrl: (path: string) => path,
}))

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

it("toggles hidden files in root and expanded directories without mixing cached listings", async () => {
  const downloadDir = vi.spyOn(sessionsApi, "getDownloadDirUrl").mockReturnValue("/download")
  const listDir = vi.spyOn(sessionsApi, "listDir").mockImplementation(async (_session, path, showHidden) => {
    const entries = path === "."
      ? [{ name: "src", path: "src", is_dir: true, created_at: 0 }]
      : []
    return showHidden
      ? [...entries, { name: ".env", path: path === "." ? ".env" : "src/.env", is_dir: false, created_at: 0 }]
      : entries
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } })
  // The real app provides the SDK client at its root; this session is not linked to a topic.
  const bladeClient = new BladeClient({
    baseUrl: "https://blade.test",
    token: "test-token",
    fetchImpl: async (input) => Response.json(String(input).endsWith("/api/chat-groups") ? [] : { runtime_type: "sandbox", chat_group_id: null }),
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <BladeProvider client={bladeClient}>
            <WorkspaceFilesPanel sessionId="hidden-files" expandedDirs={new Set([".", "src"])} />
          </BladeProvider>
        </QueryClientProvider>,
      )
    })
    const settle = async (check: () => void) => {
      await act(async () => {
        await vi.waitFor(check)
      })
    }
    await settle(() => expect(listDir).toHaveBeenCalledWith("hidden-files", "src", false))
    expect(container.textContent).not.toContain(".env")
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="显示隐藏文件"]')!.click()
    })
    await settle(() => expect(listDir).toHaveBeenCalledWith("hidden-files", "src", true))
    // 请求发出不等于结果已渲染：慢机器上两层目录的结果可能还差一次提交，等渲染到位再断言
    await settle(() => expect(container.textContent?.match(/\.env/g)).toHaveLength(2))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="隐藏隐藏文件"]')!.click()
    })
    expect(container.textContent).not.toContain(".env")
  } finally {
    act(() => root.unmount())
    client.clear()
    container.remove()
    listDir.mockRestore()
    downloadDir.mockRestore()
  }
})
