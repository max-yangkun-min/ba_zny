import {
  INITIAL_TABS,
  closeTab,
  dropMissingTabs,
  openTab,
  type TabState,
} from "@/lib/chat-room-tabs"
import { listRoomFiles } from "@/lib/chat-rooms-api"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useState } from "react"

/**
 * 中央查看区的标签状态：自己打开的文件标签 + 当前激活的标签。
 *
 * 文件被删掉时，对应的标签跟着消失。
 */
export function useRoomFileTabs(roomId: string) {
  // 自己打开的文件标签（公屏不在其中，它固定是第一个）。转移逻辑放在
  // `lib/chat-room-tabs.ts` 里做成纯函数，那里有测试；组件只持有状态。
  const [tabState, setTabState] = useState<TabState>(INITIAL_TABS)

  const openFile = useCallback((name: string) => {
    setTabState((current) => openTab(current, name))
  }, [])

  const closeFileTab = useCallback((name: string) => {
    setTabState((current) => closeTab(current, name))
  }, [])

  const activate = useCallback((tab: string) => {
    setTabState((current) => ({ ...current, active: tab }))
  }, [])

  // 文件列表由右栏也在查，这里共用同一个 query key，不会多打一次请求。
  const { data: files } = useQuery({
    queryKey: ["chat-room", roomId, "files"],
    queryFn: () => listRoomFiles(roomId),
  })
  const fileNames = useMemo(
    () => (files?.items ?? []).map((file) => file.name),
    [files],
  )
  useEffect(() => {
    // 文件被删掉之后，留着一个指向不存在文件的标签，点开是空的，比标签直接
    // 消失更让人困惑。文件列表还没回来时（undefined）什么都不做，别把标签
    // 全清了。
    if (files === undefined) return
    setTabState((current) => dropMissingTabs(current, fileNames))
  }, [fileNames, files])

  return { tabState, openFile, closeFileTab, activate }
}
