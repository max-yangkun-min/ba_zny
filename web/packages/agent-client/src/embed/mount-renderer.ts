import type { ChatMessage, ToolCallInfo } from "../schemas/message"

/**
 * 挂载式渲染器：SDK 给一个 DOM 节点和这个区块的数据，由宿主自己把内容挂上去
 * （Vue 组件、原生 DOM 都行），不需要 React。
 *
 * - 返回清理函数：数据变化时 SDK 先清理再重新挂载，区块卸载时清理。
 * - 返回 `{ update, destroy }`：数据变化时调用 `update` 原地更新，区块卸载时调用 `destroy`。
 */
export type MountResult<T> = undefined | (() => void) | MountHandle<T>

export interface MountHandle<T> {
  update?(data: T): void
  destroy(): void
}

export interface MountRendererObject<T> {
  /** 返回 false 时这个区块走 SDK 默认渲染；不写等于全部接管。 */
  match?(data: T): boolean
  mount(target: HTMLElement, data: T): MountResult<T>
}

/** 直接写函数等于 `{ mount }`：接管这一类区块的全部实例。 */
export type MountRenderer<T> = MountRendererObject<T> | ((target: HTMLElement, data: T) => MountResult<T>)

/**
 * `<blade-chat>` 元素的 `renderers` 属性（JS 属性，不是 HTML 属性）：
 *
 * ```js
 * chat.renderers = {
 *   toolCall: {
 *     match: ({ toolCall }) => toolCall.name === "draw_chart",
 *     mount(target, { toolCall }) { target.textContent = toolCall.arguments; return () => {} },
 *   },
 * }
 * ```
 */
export interface BladeChatMountRenderers {
  /** 工具调用卡片。 */
  toolCall?: MountRenderer<{ toolCall: ToolCallInfo; sessionId?: string }>
  /** 用户消息气泡。 */
  userMessage?: MountRenderer<{ message: ChatMessage }>
  /** 助手正文；`compact` 为真时正文在执行过程里。 */
  assistantText?: MountRenderer<{
    message: ChatMessage
    streaming: boolean
    compact: boolean
    sessionId?: string
  }>
}
