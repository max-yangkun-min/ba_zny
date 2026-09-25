import { getSocket } from "@/agent"
import { BladeApiError } from "@blade-hq/agent-client"
import { PanelSeparator, safeLayoutStorage } from "@/components/layout/ResizeHandle"
import { PUBLIC_TAB } from "@/lib/chat-room-tabs"
import {
  deleteRoom,
  getRoom,
  showOnStage,
  updateRoom,
  type ChatRoomMessage,
} from "@/lib/chat-rooms-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import {
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@blade-hq/ui/composites/resizable"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { ConversationPane } from "./ConversationPane"
import { MemberDetailDialog } from "./MemberDetailDialog"
import { MembersAndFilesPanel } from "./MembersAndFilesPanel"
import { RoomHeader } from "./RoomHeader"
import { StagePane } from "./StagePane"
import { useRoomFileTabs } from "./useRoomFileTabs"

// ---------------------------------------------------------------------------
// 页面：四栏布局
// ---------------------------------------------------------------------------

export function RoomWorkspace({ roomId }: { roomId: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  // 消息由对话面板持有并回传：成员详情要按作者筛"它做过什么"，不必再拉一次。
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  const [openedMemberId, setOpenedMemberId] = useState<string | null>(null)
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: "group-chat-main", storage: safeLayoutStorage })

  const { data: room, isLoading } = useQuery({
    queryKey: ["chat-room", roomId],
    queryFn: () => getRoom(roomId),
  })

  const { tabState, openFile, closeFileTab, activate } = useRoomFileTabs(roomId)

  // 大屏换手只广播状态，内容各端自己拉——所以收到就重新取一次房间详情。
  useEffect(() => {
    const socket = getSocket()
    return socket.onChatRoomStage((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    })
  }, [queryClient, roomId])

  const share = useMutation({
    mutationFn: (fileName: string) => showOnStage(roomId, fileName),
    onSuccess: () => {
      // 上屏之后切到公屏：既确认了"确实放上去了"，也省得还停在自己的标签里
      // 以为没生效。
      activate(PUBLIC_TAB)
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    },
  })

  const updateSettings = useMutation({
    mutationFn: (patch: { name?: string; agent_turn_limit?: number }) =>
      updateRoom(roomId, patch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
    },
  })

  const removeRoom = useMutation({
    mutationFn: () => deleteRoom(roomId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
      navigate("/group-chat")
    },
    onError: (error) => {
      toast.error(
        error instanceof BladeApiError && error.status === 403
          ? "只有创建这个协同空间的人才能删除它"
          : "删除协同空间失败，请稍后重试",
      )
    },
  })

  const openedMember =
    room?.members.find((m) => m.id === openedMemberId) ?? null

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        <Loader2 size={16} className="mr-2 animate-spin" />
        加载中
      </div>
    )
  }
  if (!room) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        这个协同不存在，或者你不在里面。
      </div>
    )
  }

  return (
    <>
      <ResizablePanelGroup
        orientation="horizontal"
        className="h-full"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
      >
        <ResizablePanel id="gc-conversation" style={{ overflow: "hidden" }} defaultSize="34%" minSize="22%">
          <div className="flex h-full min-h-0 flex-col">
            <RoomHeader
              room={room}
              onRename={(name) => updateSettings.mutate({ name })}
              onLimitChange={(limit) =>
                updateSettings.mutate({ agent_turn_limit: limit })
              }
              onDelete={() => removeRoom.mutate()}
            />
            <div className="min-h-0 flex-1">
              <ConversationPane
                roomId={roomId}
                members={room.members}
                paused={room.agent_paused}
                onOpenFile={openFile}
                onMessages={setMessages}
              />
            </div>
          </div>
        </ResizablePanel>

        <PanelSeparator disableDoubleClick />

        <ResizablePanel id="gc-stage" style={{ overflow: "hidden" }} defaultSize="44%" minSize="25%">
          <StagePane
            roomId={roomId}
            stage={room.stage}
            members={room.members}
            tabs={tabState.tabs}
            activeTab={tabState.active}
            onActivate={activate}
            onCloseTab={closeFileTab}
            onShare={(fileName) => share.mutate(fileName)}
            onStopSharing={() => share.mutate("")}
          />
        </ResizablePanel>

        <PanelSeparator disableDoubleClick />

        <ResizablePanel
          id="gc-right"
          style={{ overflow: "hidden" }}
          defaultSize="22%"
          minSize="16%"
          collapsedSize={0}
          collapsible
        >
          <MembersAndFilesPanel
            roomId={roomId}
            members={room.members}
            createdBy={room.created_by}
            onOpenFile={openFile}
            onShare={(fileName) => share.mutate(fileName)}
            onOpenMember={setOpenedMemberId}
          />
        </ResizablePanel>
      </ResizablePanelGroup>

      {openedMember && (
        <MemberDetailDialog
          member={openedMember}
          messages={messages}
          onOpenFile={openFile}
          onClose={() => setOpenedMemberId(null)}
        />
      )}
    </>
  )
}
