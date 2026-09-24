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
    /** Blade Agent 后端地址（形如 `http://<主机>:8020`）。 */
    baseUrl: { type: String, required: true },
    /** 连接既有会话；不传则自动新建，新建的 id 经 `session-created` 交还。 */
    sessionId: { type: String, default: undefined },
    /** 自动建会话时使用的模型。 */
    model: { type: String, default: undefined },
    /** 配色主题，默认浅色。 */
    theme: { type: String as PropType<"light" | "dark">, default: undefined },
    /** 挂载式渲染器：用自己的 Vue 组件替换工具卡片等区块（见 `defineMountRenderer`）。 */
    renderers: { type: Object as PropType<BladeChatMountRenderers>, default: undefined },
    /** 脚本地址，默认 `<baseUrl>/sdk/blade-agent.js`。 */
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
        // 地址又改了：旧地址的加载结果作废，只认最新地址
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
            // 等着元素出现的 getChat() 不会再等到了，一并失败
            rejectWaiters(error)
            emit("error", error)
          },
        )
      },
      { immediate: true },
    )

    // 渲染器是 JS 属性（不是 HTML 属性），元素出现后与 prop 保持同步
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

    // 组件卸载（例如切路由）时，还没拿到会话的 getChat() 都以失败结束：不管是在等元素出现，
    // 还是元素已经出现、在等会话连上（元素断开后不会再连）
    let rejectUnmounted: (error: Error) => void = () => {}
    const unmounted = new Promise<never>((_resolve, reject) => {
      rejectUnmounted = reject
    })
    unmounted.catch(() => {}) // 没有调用方在等时不算未处理的拒绝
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

    /** 取会话对象（等待连接就绪），与 `BladeAgent.getChat(el)` 相同。 */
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
        // 换后端就换一个新元素：旧元素记着旧后端自动建的会话，不能拿去连新后端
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
