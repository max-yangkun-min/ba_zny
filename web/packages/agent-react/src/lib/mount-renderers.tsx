import type {
  BladeChatMountRenderers,
  MountHandle,
  MountRenderer,
  MountRendererObject,
  MountResult,
} from "@blade-hq/agent-client"
import { createContext, useContext, useId, useLayoutEffect, useRef, type ReactNode } from "react"
import type { ChatViewRenderers } from "../components/ChatSurface"

/**
 * 挂载节点放在哪里。
 *
 * `<blade-chat>` 把它设成元素本身：挂载节点作为元素的 light DOM 子节点，经 Shadow DOM
 * 里的 `<slot>` 显示在区块位置，宿主页面的样式（包括 Vue 的 scoped 样式）直接生效。
 * 没有设置时（npm 包里），挂载节点就是组件内的一个 div。
 */
export const MountHostContext = createContext<HTMLElement | null>(null)

function normalizeResult<T>(result: MountResult<T>): MountHandle<T> {
  if (typeof result === "function") return { destroy: result }
  if (result && typeof result === "object") return result
  return { destroy: () => {} }
}

function toObject<T>(renderer: MountRenderer<T>): MountRendererObject<T> {
  return typeof renderer === "function" ? { mount: renderer } : renderer
}

/** 两份数据的顶层字段逐个相同时不必通知宿主（渲染器每次都会新建数据对象）。 */
function sameData(a: object, b: object): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
}

interface MountSlotProps<T extends object> {
  renderer: MountRendererObject<T>
  data: T
}

/** 给宿主一个 DOM 节点挂自己的内容；数据变化时原地更新或清理后重挂，卸载时清理。 */
export function MountSlot<T extends object>({ renderer, data }: MountSlotProps<T>) {
  const host = useContext(MountHostContext)
  const slotName = `blade-mount-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`
  const localRef = useRef<HTMLDivElement>(null)
  const dataRef = useRef(data)
  const mountedRef = useRef<{ target: HTMLElement; handle: MountHandle<T>; data: T } | null>(null)

  useLayoutEffect(() => {
    dataRef.current = data
  })

  // 与外部系统（宿主挂载的 DOM）同步：挂载一次，渲染器或挂载位置变了才重挂
  useLayoutEffect(() => {
    let target: HTMLElement
    if (host) {
      target = document.createElement("div")
      target.slot = slotName
      host.appendChild(target)
    } else {
      if (!localRef.current) return
      target = localRef.current
    }
    const initial = dataRef.current
    mountedRef.current = { target, handle: normalizeResult(renderer.mount(target, initial)), data: initial }
    return () => {
      const mounted = mountedRef.current
      mountedRef.current = null
      mounted?.handle.destroy()
      if (host) target.remove()
      else target.replaceChildren()
    }
  }, [host, renderer, slotName])

  useLayoutEffect(() => {
    const mounted = mountedRef.current
    if (!mounted || sameData(mounted.data, data)) return
    mounted.data = data
    if (mounted.handle.update) {
      mounted.handle.update(data)
      return
    }
    mounted.handle.destroy()
    mounted.target.replaceChildren()
    mounted.handle = normalizeResult(renderer.mount(mounted.target, data))
  }, [data, renderer])

  return host ? <slot name={slotName} /> : <div ref={localRef} data-blade-mount="" />
}

function slotFor<T extends object>(renderer: MountRendererObject<T>, data: T): ReactNode | null {
  if (renderer.match && !renderer.match(data)) return null
  return <MountSlot renderer={renderer} data={data} />
}

/**
 * 把挂载式渲染器转成普通 React 渲染器：两种写法走同一条渲染路径，`match` 返回
 * false 等于 React 渲染器返回 null（走默认渲染）。调用方要按 `renderers` 对象缓存结果，
 * 否则每次渲染都会得到新的渲染器、挂载内容被反复重建。
 */
export function mountRenderersToReact(
  renderers: BladeChatMountRenderers | null | undefined,
  context: { sessionId?: string } = {},
): ChatViewRenderers | undefined {
  if (!renderers) return undefined
  const result: ChatViewRenderers = {}
  if (renderers.toolCall) {
    const renderer = toObject(renderers.toolCall)
    result.toolCall = (toolCall) => slotFor(renderer, { toolCall, sessionId: context.sessionId })
  }
  if (renderers.userMessage) {
    const renderer = toObject(renderers.userMessage)
    result.userMessage = ({ message }) => slotFor(renderer, { message })
  }
  if (renderers.assistantText) {
    const renderer = toObject(renderers.assistantText)
    result.assistantText = ({ message, streaming, compact, sessionId }) =>
      slotFor(renderer, { message, streaming, compact, sessionId })
  }
  return result
}
