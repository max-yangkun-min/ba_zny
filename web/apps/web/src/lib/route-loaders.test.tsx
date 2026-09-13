// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Router } from "wouter"
import { routeElements, type RouteLoader } from "./route-loaders"

/**
 * 路由注册表把页面组件交给 wouter 的 `<Route component={...} />`，而 wouter 只往
 * `component` 上注入 `{ params }`（见 wouter 源码 `h_route`：`h(component, { params })`）。
 *
 * 页面组件**不能**声明顶层 `:param` 同名 prop——那样拿到的永远是 undefined。这个
 * 坑不会报错、也不会崩，只是页面渲染成"没选中"的空态：`/group-chat/<id>` 就是
 * 这样只显示出左栏和一句提示，看起来像点进去毫无反应。这里把契约钉住。
 */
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
    // 反面：顶层 roomId 拿不到值。页面组件若声明这个 prop 就会渲染成空态。
    expect(last?.roomId).toBeUndefined()
  })
})
