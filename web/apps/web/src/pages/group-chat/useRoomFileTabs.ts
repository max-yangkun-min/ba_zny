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

export function useRoomFileTabs(roomId: string) {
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

  const { data: files } = useQuery({
    queryKey: ["chat-room", roomId, "files"],
    queryFn: () => listRoomFiles(roomId),
  })
  const fileNames = useMemo(
    () => (files?.items ?? []).map((file) => file.name),
    [files],
  )
  useEffect(() => {
    if (files === undefined) return
    setTabState((current) => dropMissingTabs(current, fileNames))
  }, [fileNames, files])

  return { tabState, openFile, closeFileTab, activate }
}
