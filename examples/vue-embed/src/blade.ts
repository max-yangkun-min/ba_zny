import { BladeClient, type AgentSession } from "@blade-hq/agent-client"

export const baUrl = import.meta.env.VITE_BA_URL ?? "http://ly-dev:8020"
export const client = new BladeClient({ baseUrl: baUrl })

let loading: Promise<void> | undefined

export function loadBladeChat(): Promise<void> {
  if (customElements.get("blade-chat")) return Promise.resolve()
  return loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = `${baUrl}/sdk/blade-agent.js`
    const timeout = window.setTimeout(() => {
      script.remove()
      loading = undefined
      reject(new Error("聊天组件加载超时，请检查网络和 SDK 地址"))
    }, 10_000)
    script.onload = () => {
      customElements.whenDefined("blade-chat").then(() => {
        window.clearTimeout(timeout)
        resolve()
      })
    }
    script.onerror = () => {
      window.clearTimeout(timeout)
      script.remove()
      loading = undefined
      reject(new Error("聊天组件加载失败，请检查网络、跨域设置和 SDK 地址"))
    }
    document.head.append(script)
  })
}

export function getBladeChat(element: Element | null): Promise<AgentSession> {
  const api = (window as unknown as Window & {
    BladeAgent: { getChat(target: Element | null): Promise<AgentSession> }
  }).BladeAgent
  return api.getChat(element)
}
