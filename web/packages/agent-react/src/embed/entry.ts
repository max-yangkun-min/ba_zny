/**
 * blade-agent.js（IIFE）入口：纯静态 HTML 的接入方式。
 *
 * ```html
 * <script src="https://blade.example.com/sdk/blade-agent.js"></script>
 * <blade-chat base-url="https://blade.example.com"></blade-chat>
 * <script>
 *   const chat = await BladeAgent.getChat(document.querySelector("blade-chat"))
 *   chat.onCommand("map.highlight", (data) => { ... })
 * </script>
 * ```
 */
import * as agentClient from "@blade-hq/agent-client"
import type { AgentSession } from "@blade-hq/agent-client"
import { BladeChatElement, registerBladeChatElement } from "./blade-chat-element"

registerBladeChatElement()

/** 取某个 `<blade-chat>` 元素背后的会话对象（等待连接就绪）。 */
function getChat(element: Element | null): Promise<AgentSession> {
  if (!(element instanceof BladeChatElement)) {
    return Promise.reject(new Error("getChat 需要传入 <blade-chat> 元素"))
  }
  return element.waitForSession()
}

const BladeAgent = {
  getChat,
  BladeChatElement,
  // BladeClient 全量能力：不用 <blade-chat> 组件、只要状态机自绘 UI 也可以
  ...agentClient,
}

declare global {
  interface Window {
    BladeAgent: typeof BladeAgent
  }
}

window.BladeAgent = BladeAgent
// 就绪信号：本文件约 1MB，被 async 注入时业务脚本往往先执行、读到 undefined。
// 业务代码先同步读 window.BladeAgent，没有再监听本事件即可——两步都在同一个
// 同步块里，不存在中间窗口。
window.dispatchEvent(new CustomEvent("blade-agent:ready", { detail: BladeAgent }))

export type { AgentSession }
export { BladeAgent }
