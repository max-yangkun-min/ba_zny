import type { AgentSession, BladeChatMountRenderers } from "@blade-hq/agent-client"
import { defineComponent, h, onBeforeUnmount, type PropType, ref, shallowRef, watch, watchEffect } from "vue"
import { type BladeAgentGlobal, bladeAgentScriptUrl, loadBladeAgent } from "./load-script"

type BladeChatElement = HTMLElement & { renderers: BladeChatMountRenderers | null }

/**
 * `<BladeChat>` 组件实例暴露的方法。模板 ref 用它标注类型：
 * `const chat = ref<BladeChatInstance | null>(null)`。
 */
export interface BladeChatInstance {
  /** 取会话对象（等待连接就绪），与 `BladeAgent.getChat(el)` 相同。 */
  getChat(): Promise<AgentSession>
}

/**
 * `<blade-chat>` 的 Vue 组件封装：按 `baseUrl` 懒加载后端托管的 `/sdk/blade-agent.js`，
 * props 映射元素属性，emits 映射元素事件，`getChat()` 取会话对象。
 *
 * ```vue
 * <BladeChat ref="chat" :base-url="baUrl" :session-id="id" @session-ready="onReady" />
 * ```
 */
export const BladeChat = defineComponent({
  name: "BladeChat",
  props: {
    baseUrl: { type: String, required: true },
    sessionId: { type: String, default: undefined },
    model: { type: String, default: undefined },
    theme: { type: String as PropType<"light" | "dark">, default: undefined },
    renderers: { type: Object as PropType<BladeChatMountRenderers>, default: undefined },
    scriptUrl: { type: String, default: undefined },
  },
  emits: {
    "session-ready": (_session: AgentSession) => true,
    "session-created": (_sessionId: string) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit, expose }) {
    const status = ref<"loading" | "ready" | "error">("loading")
    const errorMessage = ref("")
    const element = shallowRef<BladeChatElement | null>(null)
    let bladeAgent: BladeAgentGlobal | null = null
    let elementWaiters: Array<{ resolve: (element: BladeChatElement) => void; reject: (error: Error) => void }> = []

    watch(
      () => props.scriptUrl ?? bladeAgentScriptUrl(props.baseUrl),
      (url, _previous, onCleanup) => {
        if (status.value === "ready") return
        let superseded = false
        onCleanup(() => {
          superseded = true
        })
        status.value = "loading"
        loadBladeAgent(url).then(
          (global) => {
            if (superseded) return
            bladeAgent = global
            status.value = "ready"
          },
          (error: Error) => {
            if (superseded) return
            errorMessage.value = error.message
            status.value = "error"
            rejectWaiters(error)
            emit("error", error)
          },
        )
      },
      { immediate: true },
    )

    watchEffect(() => {
      if (element.value) element.value.renderers = props.renderers ?? null
    })

    watch(element, (current) => {
      if (!current) return
      const waiters = elementWaiters
      elementWaiters = []
      for (const waiter of waiters) waiter.resolve(current)
    })

    function rejectWaiters(error: Error) {
      const waiters = elementWaiters
      elementWaiters = []
      for (const waiter of waiters) waiter.reject(error)
    }

    let rejectUnmounted: (error: Error) => void = () => {}
    const unmounted = new Promise<never>((_resolve, reject) => {
      rejectUnmounted = reject
    })
    unmounted.catch(() => {})
    onBeforeUnmount(() => {
      const error = new Error("聊天组件已卸载")
      rejectWaiters(error)
      rejectUnmounted(error)
    })

    async function connectedSession(): Promise<AgentSession> {
      if (status.value === "error") throw new Error(errorMessage.value)
      const current =
        element.value ??
        (await new Promise<BladeChatElement>((resolve, reject) => elementWaiters.push({ resolve, reject })))
      if (!bladeAgent) throw new Error("聊天组件尚未加载")
      return bladeAgent.getChat(current)
    }

    function getChat(): Promise<AgentSession> {
      return Promise.race([connectedSession(), unmounted])
    }

    expose({ getChat } satisfies BladeChatInstance)

    return () => {
      if (status.value === "error") {
        return h("div", { class: "blade-chat-load-error", role: "alert" }, errorMessage.value)
      }
      if (status.value === "loading") {
        return h("div", { class: "blade-chat-loading", "aria-busy": "true" }, "正在加载聊天组件…")
      }
      return h("blade-chat", {
        key: props.baseUrl,
        ref: element,
        "base-url": props.baseUrl,
        "session-id": props.sessionId,
        model: props.model,
        theme: props.theme,
        onBladeSessionReady: (event: CustomEvent<{ session: AgentSession }>) => emit("session-ready", event.detail.session),
        onBladeSessionCreated: (event: CustomEvent<{ sessionId: string }>) =>
          emit("session-created", event.detail.sessionId),
      })
    }
  },
})
