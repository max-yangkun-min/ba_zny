import { CommandRegistry, type CommandHandler } from "./registry"
import { isCommandEnvelope, type InboundAction } from "./protocol"

/**
 * iframe 嵌入形态的宿主端协作对象：当你把 Blade 的聊天页面用 iframe 嵌进
 * 自己的系统时，用它与 iframe 里的智能体互通——API 与同页嵌入的
 * AgentSession 完全一致（onCommand / attach / insertText / send）。
 *
 * action 的来源与同页形态相同：技能作者在工具返回值 JSON 的 `_meta.bridge`
 * 字段里写 `{ action, payload }`，Blade 页面检测到自己处于 iframe 中时会把
 * 它 postMessage 给宿主页面（见 docs/specs/260417-embed-bridge）。
 */
export interface EmbeddedChatOptions {
  /** 嵌入 Blade 页面的 iframe 元素。不传则监听来自任意子窗口的消息。 */
  iframe?: HTMLIFrameElement
  /**
   * 允许接收消息的来源（Blade 页面的 origin，如 "https://blade.example.com"）。
   * 必填：不校验来源会让任意第三方页面伪造智能体指令。
   */
  allowedOrigins: string[]
}

export interface EmbeddedChat {
  /** 监听智能体下发的指令（注册前到达的会缓冲补投）。返回取消函数。 */
  onCommand(action: string, handler: CommandHandler): () => void
  /** 把业务数据作为附件放进 iframe 里的聊天输入框。 */
  attach(label: string, data: unknown): void
  /** 往 iframe 里的聊天输入框追加文字。 */
  insertText(text: string): void
  /** 直接代用户发送一条消息。 */
  send(text: string): void
  /** 停止监听并释放资源。 */
  dispose(): void
}

export function connectEmbedded(options: EmbeddedChatOptions): EmbeddedChat {
  if (typeof window === "undefined") {
    throw new Error("connectEmbedded() 只能在浏览器中使用。")
  }
  if (!options.allowedOrigins?.length) {
    throw new Error(
      "connectEmbedded() 需要 allowedOrigins（Blade 页面的 origin），否则无法安全接收消息。",
    )
  }
  const registry = new CommandRegistry()
  const allowed = new Set(options.allowedOrigins)

  const onMessage = (event: MessageEvent) => {
    if (!allowed.has(event.origin)) return
    if (options.iframe && event.source !== options.iframe.contentWindow) return
    if (!isCommandEnvelope(event.data)) return
    registry.dispatch(event.data.action, event.data.payload, {
      toolCallId: event.data.meta?.toolCallId,
    })
  }
  window.addEventListener("message", onMessage)

  const post = (action: InboundAction, payload: unknown) => {
    const target = options.iframe?.contentWindow
    if (!target) {
      console.warn("[agent-client] connectEmbedded 未绑定 iframe，无法向智能体发送消息。")
      return
    }
    // 发往 iframe 的 targetOrigin 用配置的第一个 origin，避免 "*"
    target.postMessage(
      { __bladeBridge: true, direction: "host-to-agent", action, payload },
      options.allowedOrigins[0],
    )
  }

  return {
    onCommand: (action, handler) => registry.onCommand(action, handler),
    attach: (label, data) => {
      const content = typeof data === "string" ? data : JSON.stringify(data, null, 2)
      post("addContext", { label, content })
    },
    insertText: (text) => post("appendInput", { text }),
    send: (text) => post("sendMessage", { text }),
    dispose: () => {
      window.removeEventListener("message", onMessage)
      registry.clear()
    },
  }
}
