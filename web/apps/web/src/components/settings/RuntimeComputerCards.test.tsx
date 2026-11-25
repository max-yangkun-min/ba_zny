// @vitest-environment jsdom
import { apiFetch } from "@/agent"
import { BladeApiError } from "@blade-hq/agent-client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { expect, it, vi } from "vitest"
import { DaemonCard } from "./RuntimeComputerCards"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
vi.mock("@/agent", () => ({ apiFetch: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

it.each([
  [409, "daemon 在线时不能删除，请先停止 daemon 进程", "电脑仍在线，请先关闭电脑上的连接程序。"],
  [409, "该连接状态已更改", "该连接状态已更改"],
  [500, "连接服务暂时不可用", "连接服务暂时不可用"],
])("电脑删除失败时展示对应原因（HTTP %s: %s）", async (status, reason, description) => {
  const container = document.createElement("div")
  const root = createRoot(container)
  const client = new QueryClient()
  vi.mocked(toast.error).mockClear()
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({ version: "1.0.0" })
    .mockRejectedValueOnce(new BladeApiError(new Response(null, { status }), reason))
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <DaemonCard
          instance={{
            id: "daemon-1",
            machine_id: "machine-1",
            label: "我的电脑",
            hostname: null,
            os: null,
            arch: null,
            blade_home: null,
            workspace: null,
            online: false,
            allowed_paths: [],
          }}
          onRefresh={vi.fn()}
        />
      </QueryClientProvider>,
    ))
    await act(async () => container.querySelector<HTMLButtonElement>('button[title="删除"]')!.click())
    expect(toast.error).toHaveBeenCalledWith("删除失败", { description })
  } finally {
    act(() => root.unmount())
    client.clear()
  }
})
