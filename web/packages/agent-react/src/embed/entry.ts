import * as agentClient from "@blade-hq/agent-client"
import type { AgentSession } from "@blade-hq/agent-client"
// Capture the classic script URL while document.currentScript is still available.
import "./load-plan-graph"
import { BladeChatElement, registerBladeChatElement } from "./blade-chat-element"

registerBladeChatElement()

function getChat(element: Element | null): Promise<AgentSession> {
  if (!(element instanceof BladeChatElement)) {
    return Promise.reject(new Error("getChat 需要传入 <blade-chat> 元素"))
  }
  return element.waitForSession()
}

const BladeAgent = {
  getChat,
  BladeChatElement,
  ...agentClient,
}

declare global {
  interface Window {
    BladeAgent: typeof BladeAgent
  }
}

window.BladeAgent = BladeAgent
window.dispatchEvent(new CustomEvent("blade-agent:ready", { detail: BladeAgent }))

export type { AgentSession }
export { BladeAgent }
