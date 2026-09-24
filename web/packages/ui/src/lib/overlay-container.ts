import { createContext, useContext } from "react"

/**
 * 弹层挂载约定。Radix 弹层默认 Portal 到 document.body，有两种场合不行：
 *
 * 1. **Shadow DOM**（`<blade-chat>`）：document.body 在 Shadow DOM 外面，内置样式够不着，
 *    弹层会以裸 HTML 出现在宿主页面上。`<blade-chat>` 在 shadow root 顶层建一个无 transform
 *    的专用节点，经 `OverlayRootProvider` 注入，所有弹层都挂到那里。普通页面不设置，
 *    行为与 Radix 默认一致。
 *
 * 2. **靠 DOM contains() 判断“鼠标/焦点离开”的容器**（侧栏 rail 悬浮展开层）：弹层内容一旦
 *    Portal 出去，鼠标移进弹层在浏览器眼里就是“离开了”，容器收起而弹层晾在原地。这类容器
 *    经 `PortalContainerProvider` 把自己的某个子节点声明成非模态弹层的挂载点。
 *
 * 模态弹层（Dialog、AlertDialog、Sheet）在 Shadow DOM 里的 Tab 循环见 lib/shadow-focus.ts。
 * 模态弹层用 `position: fixed` 居中或铺满视口，容器带 CSS
 * transform 时 fixed 的参照系会变成那个祖先（rail 悬浮层就用 translate-x 做滑入），所以
 * 模态只认弹层根、不认第 2 种容器。Tooltip 纯展示、不参与“离开区域”判定，同样只认弹层根。
 */
const OverlayRootContext = createContext<HTMLElement | null>(null)
const PortalContainerContext = createContext<HTMLElement | null>(null)

/** 弹层根节点：Shadow DOM 宿主注入；普通页面不设置。 */
export const OverlayRootProvider = OverlayRootContext.Provider

/** 非模态弹层（Popover、DropdownMenu、HoverCard、Select）的挂载点。 */
export const PortalContainerProvider = PortalContainerContext.Provider

/** 模态弹层与 Tooltip 的挂载点：弹层根，未设置时返回 undefined（Radix 默认 document.body）。 */
export function useOverlayRoot(): HTMLElement | undefined {
  return useContext(OverlayRootContext) ?? undefined
}

/** 非模态弹层的挂载点：就近的非模态容器，其次弹层根，都没有时返回 undefined。 */
export function usePortalContainer(): HTMLElement | undefined {
  const container = useContext(PortalContainerContext)
  const root = useContext(OverlayRootContext)
  return container ?? root ?? undefined
}
