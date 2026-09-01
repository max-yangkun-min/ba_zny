import { createContext, useContext } from "react"

/** Radix 的弹层内容（Popover、DropdownMenu……）默认 Portal 到 document.body——
 * 跟触发它的 DOM 子树完全脱钩。大多数场合无所谓，但像侧栏 rail 悬浮展开这种
 * "鼠标/焦点离开这块区域就自动收起"的容器，判断"离开"靠的正是 DOM
 * contains()；弹层内容一旦 Portal 出去，鼠标移进去在浏览器眼里就是"离开了"，
 * 会把容器收起，弹层内容却不会跟着收，只能晾在原地。
 *
 * 这个 Context 让这类容器把自己的某个子节点声明成"弹层该 Portal 到哪"，弹层
 * 内容落在那个子树里，contains() 判断就天然覆盖住它，不需要每个用到弹层的
 * 场景各自维护一份"弹层开着就不许收起"的状态。不设置（多数场合）就走 Radix
 * 默认的 document.body，行为不变。
 *
 * 只适用于 Popover/DropdownMenu 这类非模态、跟随触发元素定位的弹层——Dialog
 * 之类用 `position: fixed` 居中/铺满整个视口的模态框不要接这个：容器如果带
 * CSS transform（悬浮展开层用 translate-x 做滑入滑出动效），`fixed` 定位的
 * 参照系会从视口变成那个有 transform 的祖先，直接破坏模态框的居中/铺满。 */
export const PortalContainerContext = createContext<HTMLElement | null>(null)

export const PortalContainerProvider = PortalContainerContext.Provider

export function usePortalContainer(): HTMLElement | undefined {
  return useContext(PortalContainerContext) ?? undefined
}
