import { createContext, useContext } from "react"

/** 左侧栏外壳（UnifiedShell）给主区内容的标记。单独成文件，骨架等轻组件不必引入整个外壳。 */
export const InShellContext = createContext(false)

/** 是否渲染在左侧栏外壳的主区里：加载骨架据此只画主区，不再画一份假侧栏。 */
export function useIsInShell() {
  return useContext(InShellContext)
}
