import { BladeClient, type AgentSession, type BladeChatMountRenderers } from "@blade-hq/agent-client"
import { OverlayRootProvider } from "@blade-hq/ui/lib/overlay-container"
import { createElement, type FunctionComponent } from "react"
import { createRoot, type Root } from "react-dom/client"
import { ChatView } from "../components/ChatView"
import { BladeProvider } from "../context"
import { MountHostContext, mountRenderersToReact } from "../lib/mount-renderers"
import type { ChatViewRenderers } from "../components/ChatSurface"

// IIFE 构建时由 tsup 以文本形式内联（见 tsup.embed.config.ts）。
// embed-styles.css 由 gen-embed-styles.mjs 生成：手写基础样式 + Tailwind
// 编译出的组件工具类，注入 Shadow DOM 后与宿主页面样式互不干扰。
// @ts-expect-error 由构建期 loader 处理
import styleText from "./embed-styles.css"

/** 同一 base-url 共享一个 BladeClient（一条连接、一份鉴权）。 */
const clientPool = new Map<string, BladeClient>()

function clientFor(baseUrl: string): BladeClient {
  let client = clientPool.get(baseUrl)
  if (!client) {
    client = new BladeClient({ baseUrl })
    clientPool.set(baseUrl, client)
  }
  return client
}

interface SessionWaiter {
  resolve: (session: AgentSession) => void
}

/**
 * `<blade-chat base-url="https://..." session-id="可选" theme="light|dark">`
 *
 * 纯静态页面的聊天入口：Shadow DOM 内渲染完整 ChatView，
 * 未登录时组件自带登录引导，不传 session-id 自动建会话。
 */
export class BladeChatElement extends HTMLElement {
  static observedAttributes = ["base-url", "session-id", "model", "theme"]

  private root: Root | null = null
  private shadow: ShadowRoot | null = null
  private mountPoint: HTMLDivElement | null = null
  /** 弹层根：Shadow DOM 里 Radix 弹层默认挂的 document.body 够不着内置样式，统一挂到这里。 */
  private overlayRoot: HTMLDivElement | null = null

  /** 当前会话（连接完成后可用）；BladeAgent.getChat() 依赖它。 */
  session: AgentSession | null = null
  private sessionWaiters: SessionWaiter[] = []
  /** 自动创建的会话 id：attribute 变化触发的重渲染要继续用它，避免重复建会话。 */
  private autoCreatedSessionId: string | null = null
  private mountRenderers: BladeChatMountRenderers | null = null
  /** 转换后的 React 渲染器按渲染器对象缓存，避免每次渲染重建挂载内容。 */
  private reactRenderers: { source: BladeChatMountRenderers | null; value?: ChatViewRenderers } = {
    source: null,
  }

  /**
   * 挂载式渲染器（JS 属性，不是 HTML 属性）：为工具卡片、用户消息、助手正文提供
   * DOM 节点与数据，由宿主自己挂载内容（Vue 组件、原生 DOM 都行）。
   * 挂载节点是本元素的 light DOM 子节点，经 `<slot>` 显示在对应位置。
   */
  get renderers(): BladeChatMountRenderers | null {
    return this.mountRenderers
  }

  set renderers(value: BladeChatMountRenderers | null) {
    this.mountRenderers = value ?? null
    if (this.isConnected && this.shadow) this.render()
  }

  private currentReactRenderers(): ChatViewRenderers | undefined {
    if (this.reactRenderers.source !== this.mountRenderers) {
      const element = this
      this.reactRenderers = {
        source: this.mountRenderers,
        // 会话 id 在调用时读：自动建出的会话不会触发重渲染
        value: mountRenderersToReact(this.mountRenderers, {
          get sessionId() {
            return element.session?.sessionId ?? element.getAttribute("session-id") ?? undefined
          },
        }),
      }
    }
    return this.reactRenderers.value
  }

  connectedCallback(): void {
    // 元素升级前就被赋过值的 renderers 会成为实例自有属性、挡住上面的 setter，这里接管过来
    if (Object.prototype.hasOwnProperty.call(this, "renderers")) {
      const value = (this as { renderers?: BladeChatMountRenderers | null }).renderers
      Reflect.deleteProperty(this, "renderers")
      this.mountRenderers = value ?? null
    }
    if (!this.shadow) {
      this.shadow = this.attachShadow({ mode: "open" })
      const style = document.createElement("style")
      style.textContent = styleText as unknown as string
      this.shadow.appendChild(style)
      this.mountPoint = document.createElement("div")
      this.mountPoint.className = "blade-chat-host"
      this.shadow.appendChild(this.mountPoint)
      // 放在 shadow root 顶层、聊天根节点之外：模态弹层用 position: fixed，祖先带 transform
      // 就会改变定位参照，这里不挂任何样式，保证它没有 transform。
      this.overlayRoot = document.createElement("div")
      this.overlayRoot.setAttribute("data-blade-overlay-root", "")
      this.shadow.appendChild(this.overlayRoot)
    }
    this.adoptUserStyles()
    this.render()
  }

  /**
   * 自定义样式口子：<blade-chat> 的直接 <style> 子元素会被拷入 Shadow DOM，
   * 排在内置样式之后（同优先级时后者胜）。配合内置的 .blade-chat-* 类名、
   * ::part()（每个可见区块都带与锚点同名的 part，如
   * blade-chat::part(user-bubble)）与 CSS 变量（--primary / --background 等，
   * 页面直接对 blade-chat 元素设置即可穿透），无需构建工具即可深度定制。
   */
  private adoptUserStyles(): void {
    if (!this.shadow) return
    for (const styleEl of Array.from(this.querySelectorAll(":scope > style"))) {
      const clone = document.createElement("style")
      clone.textContent = styleEl.textContent
      clone.setAttribute("data-blade-user-style", "")
      this.shadow.appendChild(clone)
      styleEl.remove()
    }
  }

  disconnectedCallback(): void {
    // React 卸载会触发 useAgentSession 的清理（延迟归还会话引用）
    this.root?.unmount()
    this.root = null
    this.session = null
  }

  attributeChangedCallback(): void {
    if (this.isConnected && this.shadow) this.render()
  }

  /** 等待会话就绪（页面协作用）。 */
  waitForSession(): Promise<AgentSession> {
    if (this.session) return Promise.resolve(this.session)
    return new Promise((resolve) => {
      this.sessionWaiters.push({ resolve })
    })
  }

  private handleSessionReady = (session: AgentSession): void => {
    this.session = session
    const waiters = this.sessionWaiters
    this.sessionWaiters = []
    for (const waiter of waiters) waiter.resolve(session)
    this.dispatchEvent(new CustomEvent("blade-session-ready", { detail: { session } }))
  }

  private render(): void {
    const baseUrl = this.getAttribute("base-url")
    if (!baseUrl || !this.mountPoint) return
    const sessionId = this.getAttribute("session-id") ?? this.autoCreatedSessionId ?? undefined
    // model 属性：自动建会话时指定模型（不指定则用后端默认模型）
    const model = this.getAttribute("model") ?? undefined
    // theme 属性：Shadow DOM 里的选择器匹配不到宿主页面上的 data-theme，
    // 所以深浅主题只能由这个属性传进来，由 ChatView 落到聊天根节点上。
    const theme = this.getAttribute("theme") === "dark" ? "dark" : undefined

    this.root ??= createRoot(this.mountPoint)
    this.root.render(
      createElement(
        OverlayRootProvider,
        { value: this.overlayRoot },
        createElement(
          MountHostContext.Provider,
          { value: this },
          createElement(
          // createElement 的 props 参数不含 children，这里以窄化后的组件类型走"第三参传 children"
          BladeProvider as FunctionComponent<{ client: BladeClient }>,
          { client: clientFor(baseUrl) },
          createElement(ChatView, {
            sessionId,
            theme,
            createOptions: model ? { model } : undefined,
            onSessionCreated: (id: string) => {
              this.autoCreatedSessionId = id
              this.dispatchEvent(new CustomEvent("blade-session-created", { detail: { sessionId: id } }))
            },
            onSessionReady: this.handleSessionReady,
            renderers: this.currentReactRenderers(),
          }),
          ),
        ),
      ),
    )
  }
}

export function registerBladeChatElement(): void {
  if (!customElements.get("blade-chat")) {
    customElements.define("blade-chat", BladeChatElement)
  }
}
