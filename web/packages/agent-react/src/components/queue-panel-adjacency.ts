/**
 * "队列面板下面紧不紧贴输入框"的传递通道。
 *
 * 面板与"中间有没有别的内容"分属两个组件：内容（MCP 暂存、`composerBanner`）
 * 由 `ChatSurface` / 内置 Web 管，面板节点却是宿主建好传进来的。用 context
 * 把这一位传下去，避免让宿主自己去拼这个判断（它看不到那份 state）。
 *
 * 单独放一个文件而不是挂在 `SessionQueuePanel.tsx` 上：那份文件导出的东西
 * 会计入 SDK 公共面（`public-api.md` 按文件扫描），而这是纯内部约定，
 * 不该出现在第三方接入方的接口清单里。
 */
import { createContext } from "react"

export const QueuePanelAdjacencyContext = createContext<boolean | null>(null)
