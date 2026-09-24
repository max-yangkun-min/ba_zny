import { expect, it, vi } from "vitest"
import { createApp, h, ref } from "vue"
import { BladeChat, type BladeChatInstance } from "../src"

it("脚本加载失败时，已在等待和之后调用的 getChat() 都失败，不会一直挂起", async () => {
  const chat = ref<BladeChatInstance | null>(null)
  const onError = vi.fn()
  const host = document.createElement("div")
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(BladeChat, { ref: chat, baseUrl: "http://blade.test", onError }),
  })
  app.mount(host)

  const pending = chat.value!.getChat()
  const script = document.head.querySelector<HTMLScriptElement>('script[src="http://blade.test/sdk/blade-agent.js"]')
  script!.dispatchEvent(new Event("error"))

  await expect(pending).rejects.toThrow("聊天组件加载失败")
  await expect(chat.value!.getChat()).rejects.toThrow("聊天组件加载失败")
  expect(onError).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  app.unmount()
})

it("元素出现前组件就卸载时，等待中的 getChat() 失败", async () => {
  const chat = ref<BladeChatInstance | null>(null)
  const host = document.createElement("div")
  document.body.appendChild(host)
  const app = createApp({ render: () => h(BladeChat, { ref: chat, baseUrl: "http://other.test" }) })
  app.mount(host)
  const pending = chat.value!.getChat()
  app.unmount()
  await expect(pending).rejects.toThrow("聊天组件已卸载")
})

it("元素已出现、会话还没连上时组件卸载，等待中的 getChat() 失败", async () => {
  class PendingBladeChat extends HTMLElement {
    renderers: unknown = null
  }
  customElements.define("blade-chat", PendingBladeChat)
  // 会话永远不就绪：模拟元素已渲染但还在连接
  window.BladeAgent = { getChat: () => new Promise(() => {}) }
  const chat = ref<BladeChatInstance | null>(null)
  const host = document.createElement("div")
  document.body.appendChild(host)
  const app = createApp({ render: () => h(BladeChat, { ref: chat, baseUrl: "http://third.test" }) })
  app.mount(host)
  await vi.waitFor(() => expect(host.querySelector("blade-chat")).not.toBeNull())
  const pending = chat.value!.getChat()
  app.unmount()
  await expect(pending).rejects.toThrow("聊天组件已卸载")
})
