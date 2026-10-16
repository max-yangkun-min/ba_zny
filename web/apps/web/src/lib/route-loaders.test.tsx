// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Router } from "wouter"
import { routeElements, type RouteLoader } from "./route-loaders"

describe("路由注册表的 params 注入契约", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    // React 19 的 act() 需要显式声明测试环境，否则每轮渲染都会打一条
    // "not configured to support act" 警告。
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("component 收到的是 params 包装，页面从 params 里取路由参数", async () => {
    const seen: Array<{ params?: { roomId?: string }; roomId?: string }> = []

    const loader: RouteLoader = {
      paths: ["/group-chat/:roomId"],
      component: ((props: { params?: { roomId?: string } }) => {
        seen.push(props)
        return null
      }) as RouteLoader["component"],
      isLoaded: () => true,
      load: () => Promise.resolve(),
    }

    const hook = () => ["/group-chat/room_eb76ba598f2b4b38", () => {}] as const

    await act(async () => {
      root.render(
        <Router hook={hook as never}>{routeElements([loader])}</Router>,
      )
    })

    const last = seen.at(-1)
    expect(last?.params?.roomId).toBe("room_eb76ba598f2b4b38")
    expect(last?.roomId).toBeUndefined()
  })
})
