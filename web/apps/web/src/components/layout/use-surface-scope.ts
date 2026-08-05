import { useCallback, useState } from "react"

/**
 * 给走 Portal 的弹层拿到正确的作用域 class（见仓库根 SWF_DESIGN.md §2）。
 *
 * Popover / DropdownMenu / Select / Tooltip / Dialog 的内容都渲染到 body 下，
 * 不是调用方的后代节点，所以拿不到软件工厂根容器上的 data-surface="factory"，
 * 令牌会退回全局值——主体是黑白、弹层还是智能助手的配色，而且不会报错。
 *
 * 共用组件（同时服务软件工厂和智能助手）不能写死 swf-surface，也不适合让每个
 * 调用方逐层传 prop。这里让组件自己往上找一次所在的作用域：
 *
 *   const [anchorRef, scopeClass] = useSurfaceScope()
 *   <div ref={anchorRef}>
 *     <PopoverTrigger .../>
 *     <PopoverContent className={scopeClass}>...</PopoverContent>
 *   </div>
 *
 * 用 callback ref 而不是 useRef + useLayoutEffect：锚点可能在首次挂载之后才出现
 * （例如 FilePreviewTab 桌面端默认钉住文件树，走的是不带锚点的那个分支，用户取消
 * 钉住后锚点才渲染）。effect 只在挂载时跑一次的话，那种情况下永远探测不到作用域，
 * 弹层会安静地退回全局配色。callback ref 在元素真正挂载时才被调用，天然覆盖延迟挂载。
 */
/** 软件工厂作用域的 class 标记。Portal 内容手动挂它，探测时也认它。 */
const FACTORY_SCOPE_CLASS = "swf-surface"

export function useSurfaceScope() {
  const [scopeClass, setScopeClass] = useState("")

  const anchorRef = useCallback((node: HTMLElement | null) => {
    // 卸载时（node 为 null）保留上一次的结果：同一个组件不会在两个作用域之间搬家，
    // 清空只会让弹层在重新挂载的瞬间闪一下全局配色。
    if (!node) return
    // 工厂作用域有两种标记，两种都要认：
    //   data-surface="factory"  页面根容器，普通 DOM 后代靠它继承令牌
    //   .swf-surface            Portal 内容自己挂的（抽屉、下拉、确认弹窗……）
    // 只认前者的话，渲染在 MobileFactoryPanelDrawer 里的共用组件探测不到作用域，
    // 它们自己的弹层会安静地退回智能助手配色——抽屉是 Portal，拿不到页面根的 data-surface。
    const surface = node.closest<HTMLElement>(`[data-surface], .${FACTORY_SCOPE_CLASS}`)
    if (!surface) {
      setScopeClass("")
      return
    }
    const inFactory =
      surface.dataset.surface === "factory" || surface.classList.contains(FACTORY_SCOPE_CLASS)
    setScopeClass(inFactory ? FACTORY_SCOPE_CLASS : "")
  }, [])

  return [anchorRef, scopeClass] as const
}
