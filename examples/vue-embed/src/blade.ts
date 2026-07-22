import { BladeClient, type AgentSession } from "@blade-hq/agent-client"

export const baUrl = import.meta.env.VITE_BA_URL ?? "http://ly-dev:8020"
export const client = new BladeClient({ baseUrl: baUrl })

let loading: Promise<void> | undefined

export function loadBladeChat(): Promise<void> {
  if (customElements.get("blade-chat")) return Promise.resolve()
  return loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = `${baUrl}/sdk/blade-agent.js`
    script.onload = () => resolve()
    script.onerror = () => {
      script.remove()
      loading = undefined
      reject(new Error("聊天组件加载失败"))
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
