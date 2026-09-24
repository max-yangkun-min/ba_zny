import type { ToolCallInfo } from "@blade-hq/agent-client"
import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { MountHostContext, mountRenderersToReact } from "../src/lib/mount-renderers"

function toolCall(overrides: Partial<ToolCallInfo> = {}): ToolCallInfo {
  return { id: "call-1", name: "draw_chart", arguments: "{}", status: "done", ...overrides }
}

function ToolSlot({ renderers, info }: { renderers: ReturnType<typeof mountRenderersToReact>; info: ToolCallInfo }) {
  return <div data-testid="slot">{renderers?.toolCall?.(info) ?? "默认卡片"}</div>
}

describe("挂载式渲染器", () => {
  it("match 返回 false 时走默认渲染，不调用 mount", () => {
    const mount = vi.fn()
    const renderers = mountRenderersToReact({ toolCall: { match: () => false, mount } })
    const view = render(<ToolSlot renderers={renderers} info={toolCall()} />)
    expect(view.getByTestId("slot").textContent).toBe("默认卡片")
    expect(mount).not.toHaveBeenCalled()
  })

  it("返回 update 时原地更新，数据不变不通知，卸载时 destroy", () => {
    const update = vi.fn()
    const destroy = vi.fn()
    const mount = vi.fn((target: HTMLElement, data: { toolCall: ToolCallInfo }) => {
      target.textContent = data.toolCall.status ?? ""
      return { update, destroy }
    })
    const renderers = mountRenderersToReact({ toolCall: { mount } })
    const first = toolCall({ status: "pending" })
    const view = render(<ToolSlot renderers={renderers} info={first} />)
    expect(view.getByTestId("slot").textContent).toBe("pending")

    view.rerender(<ToolSlot renderers={renderers} info={first} />)
    expect(update).not.toHaveBeenCalled()

    const next = toolCall({ status: "done" })
    view.rerender(<ToolSlot renderers={renderers} info={next} />)
    expect(mount).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith({ toolCall: next, sessionId: undefined })

    view.unmount()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it("只返回清理函数时，数据变化先清理再重挂", () => {
    const cleanups: string[] = []
    const renderers = mountRenderersToReact({
      toolCall: (target, { toolCall: info }) => {
        target.textContent = info.status ?? ""
        return () => { cleanups.push(info.status ?? "") }
      },
    })
    const view = render(<ToolSlot renderers={renderers} info={toolCall({ status: "pending" })} />)
    view.rerender(<ToolSlot renderers={renderers} info={toolCall({ status: "done" })} />)
    expect(cleanups).toEqual(["pending"])
    expect(view.getByTestId("slot").textContent).toBe("done")
  })

  it("设置了挂载宿主时，节点放在宿主的 light DOM 里并经 slot 显示，卸载后移除", () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const renderers = mountRenderersToReact({
      toolCall: (target) => {
        target.textContent = "宿主内容"
      },
    })
    const view = render(
      <MountHostContext.Provider value={host}>
        <ToolSlot renderers={renderers} info={toolCall()} />
      </MountHostContext.Provider>,
    )
    const slot = view.getByTestId("slot").querySelector("slot")
    const target = host.querySelector(":scope > div[slot]")
    expect(target?.textContent).toBe("宿主内容")
    expect(slot?.getAttribute("name")).toBe(target?.getAttribute("slot"))
    view.unmount()
    expect(host.children).toHaveLength(0)
    host.remove()
  })
})
