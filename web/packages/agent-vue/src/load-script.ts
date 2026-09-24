import type { AgentSession } from "@blade-hq/agent-client"

/** `/sdk/blade-agent.js` 挂在 window 上的全局对象里本包用到的部分。 */
export interface BladeAgentGlobal {
  getChat(element: Element | null): Promise<AgentSession>
}

declare global {
  interface Window {
    BladeAgent?: BladeAgentGlobal
  }
}

const LOAD_TIMEOUT_MS = 15_000
/** 整个页面只加载一份：`blade-chat` 只能注册一次，第二份脚本的 BladeAgent 认不出已注册的元素。 */
let loading: { url: string; promise: Promise<BladeAgentGlobal> } | null = null

/** 后端托管的聊天组件脚本地址：`<baseUrl>/sdk/blade-agent.js`。 */
export function bladeAgentScriptUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/sdk/blade-agent.js`
}

/**
 * 加载 `<blade-chat>` 的脚本。整个页面只加载一次：已经加载过或正在加载（哪怕地址不同）
 * 都复用同一份——一个页面只能注册一次同名自定义元素，多个后端地址由元素的 `base-url` 区分。
 */
export function loadBladeAgent(scriptUrl: string): Promise<BladeAgentGlobal> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("聊天组件只能在浏览器中加载"))
  }
  if (window.BladeAgent && customElements.get("blade-chat")) {
    return Promise.resolve(window.BladeAgent)
  }
  if (loading) {
    // 别的地址正在加载：它失败了（元素没注册成）再用自己的地址试，别被别人的坏地址连累
    if (loading.url === scriptUrl) return loading.promise
    return loading.promise.catch(() => loadBladeAgent(scriptUrl))
  }

  const promise = new Promise<BladeAgentGlobal>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = scriptUrl
    const fail = (message: string) => {
      window.clearTimeout(timer)
      script.remove()
      loading = null
      reject(new Error(message))
    }
    const timer = window.setTimeout(() => fail("聊天组件加载超时，请检查网络和后端地址"), LOAD_TIMEOUT_MS)
    script.onload = () => {
      customElements.whenDefined("blade-chat").then(() => {
        window.clearTimeout(timer)
        if (window.BladeAgent) resolve(window.BladeAgent)
        else fail("聊天组件脚本没有注册 BladeAgent，请确认后端地址")
      })
    }
    script.onerror = () => fail("聊天组件加载失败，请检查网络、跨域设置和后端地址")
    document.head.append(script)
  })
  loading = { url: scriptUrl, promise }
  return promise
}
