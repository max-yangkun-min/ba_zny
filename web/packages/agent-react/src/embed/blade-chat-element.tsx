import { KeepToolStepsOpenContext } from "../components/ExecutionProcessContext"
import { BladeClient, type AgentSession, type BladeChatMountRenderers } from "@blade-hq/agent-client"
import { OverlayRootProvider } from "@blade-hq/ui/lib/overlay-container"
import { createElement, type FunctionComponent } from "react"
import { createRoot, type Root } from "react-dom/client"
import { ChatView } from "../components/ChatView"
import { BladeProvider } from "../context"
import { MountHostContext, mountRenderersToReact } from "../lib/mount-renderers"
import type { ChatViewRenderers } from "../chat/customization"

// @ts-expect-error 由构建期 loader 处理
import styleText from "./embed-styles.css"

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
      this.overlayRoot = document.createElement("div")
      this.overlayRoot.setAttribute("data-blade-overlay-root", "")
      this.shadow.appendChild(this.overlayRoot)
    }
    this.adoptUserStyles()
    this.render()
  }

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
          BladeProvider as FunctionComponent<{ client: BladeClient }>,
          { client: clientFor(baseUrl) },
          createElement(
            KeepToolStepsOpenContext.Provider,
            { value: true },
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
      ),
    )
  }
}

export function registerBladeChatElement(): void {
  if (!customElements.get("blade-chat")) {
    customElements.define("blade-chat", BladeChatElement)
  }
}
