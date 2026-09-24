import type { AgentSession, SessionState } from "@blade-hq/agent-client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createApp, defineComponent, effectScope, h, nextTick, ref, shallowRef } from "vue"
import { BladeChat, type BladeChatInstance, defineMountRenderer, useAgentSession } from "../src"

/** 最小的会话替身：只实现 getState / subscribe。 */
function fakeSession(sessionId: string) {
  let state = { messages: [], isStreaming: false } as unknown as SessionState
  const listeners = new Set<() => void>()
  return {
    sessionId,
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(next: Partial<SessionState>) {
      state = { ...state, ...next }
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe("useAgentSession", () => {
  it("跟随会话快照更新，换会话时换订阅，作用域销毁时取消订阅", () => {
    const first = fakeSession("a")
    const second = fakeSession("b")
    const current = shallowRef<AgentSession | null>(first as unknown as AgentSession)
    const scope = effectScope()
    const state = scope.run(() => useAgentSession(current))!

    expect(state.value?.isStreaming).toBe(false)
    first.emit({ isStreaming: true })
    expect(state.value?.isStreaming).toBe(true)

    current.value = second as unknown as AgentSession
    return nextTick().then(() => {
      expect(first.listenerCount()).toBe(0)
      expect(second.listenerCount()).toBe(1)
      expect(state.value?.isStreaming).toBe(false)

      scope.stop()
      expect(second.listenerCount()).toBe(0)
    })
  })
})

describe("defineMountRenderer", () => {
  it("数据变化时原地更新，组件内部状态不丢；destroy 卸载应用", async () => {
    const mounted = vi.fn()
    const Card = defineComponent({
      props: { data: { type: Object, required: true } },
      setup(props) {
        const clicks = ref(0)
        mounted()
        return () => h("button", { onClick: () => clicks.value++ }, `${(props.data as { label: string }).label}:${clicks.value}`)
      },
    })
    const renderer = defineMountRenderer<{ label: string }>(Card, { match: ({ label }) => label !== "跳过" })
    expect(renderer.match?.({ label: "跳过" })).toBe(false)

    const target = document.createElement("div")
    const handle = renderer.mount(target, { label: "一" }) as { update(d: { label: string }): void; destroy(): void }
    target.querySelector("button")?.click()
    await nextTick()
    handle.update({ label: "二" })
    await nextTick()
    expect(target.textContent).toBe("二:1")
    expect(mounted).toHaveBeenCalledTimes(1)

    handle.destroy()
    expect(target.textContent).toBe("")
  })
})

describe("BladeChat", () => {
  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("属性、事件、渲染器与 getChat 都映射到 <blade-chat>", async () => {
    class FakeBladeChat extends HTMLElement {
      renderers: unknown = null
    }
    if (!customElements.get("blade-chat")) customElements.define("blade-chat", FakeBladeChat)
    const session = { sessionId: "s-1" } as AgentSession
    window.BladeAgent = { getChat: vi.fn(async () => session) }

    const renderers = { toolCall: () => undefined }
    const baseUrl = ref("http://blade.test")
    const ready = vi.fn()
    const created = vi.fn()
    const chat = ref<BladeChatInstance | null>(null)
    const host = document.createElement("div")
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(BladeChat, {
          ref: chat,
          baseUrl: baseUrl.value,
          sessionId: "s-1",
          theme: "dark",
          renderers,
          onSessionReady: ready,
          onSessionCreated: created,
        }),
    })
    app.mount(host)
    await vi.waitFor(() => expect(host.querySelector("blade-chat")).not.toBeNull())

    const element = host.querySelector("blade-chat") as FakeBladeChat
    expect(element.getAttribute("base-url")).toBe("http://blade.test")
    expect(element.getAttribute("session-id")).toBe("s-1")
    expect(element.getAttribute("theme")).toBe("dark")
    expect(element.hasAttribute("model")).toBe(false)
    expect(element.renderers).toBe(renderers)

    element.dispatchEvent(new CustomEvent("blade-session-ready", { detail: { session } }))
    element.dispatchEvent(new CustomEvent("blade-session-created", { detail: { sessionId: "s-2" } }))
    expect(ready).toHaveBeenCalledWith(session)
    expect(created).toHaveBeenCalledWith("s-2")

    await expect(chat.value?.getChat()).resolves.toBe(session)
    expect(window.BladeAgent.getChat).toHaveBeenCalledWith(element)

    // 换后端：换一个新元素，不沿用旧后端的会话状态
    baseUrl.value = "http://other-blade.test"
    await nextTick()
    const next = host.querySelector("blade-chat") as FakeBladeChat
    expect(next).not.toBe(element)
    expect(next.getAttribute("base-url")).toBe("http://other-blade.test")
    app.unmount()
  })
})
