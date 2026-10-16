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
import { useIsMobile } from "@/hooks/use-is-mobile"
import { Loader2, MonitorUp, Users } from "lucide-react"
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
import { MobileRoomSheet } from "./MobileRoomSheet"
import { RoomHeader } from "./RoomHeader"
import { StagePane } from "./StagePane"
import { useRoomFileTabs } from "./useRoomFileTabs"


export function RoomWorkspace({ roomId }: { roomId: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  const [openedMemberId, setOpenedMemberId] = useState<string | null>(null)
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: "group-chat-main", storage: safeLayoutStorage })
  const isMobile = useIsMobile()
  const [mobileSheet, setMobileSheet] = useState<"stage" | "members" | null>(null)

  const { data: room, isLoading } = useQuery({
    queryKey: ["chat-room", roomId],
    queryFn: () => getRoom(roomId),
  })

  const { tabState, openFile, closeFileTab, activate } = useRoomFileTabs(roomId)
  const showFile = (name: string) => {
    openFile(name)
    if (isMobile) setMobileSheet("stage")
  }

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
      activate(PUBLIC_TAB)
      if (isMobile) setMobileSheet("stage")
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

  const conversation = (
    <div className="flex h-full min-h-0 flex-col">
      <RoomHeader
        room={room}
        onRename={(name) => updateSettings.mutate({ name })}
        onLimitChange={(limit) =>
          updateSettings.mutate({ agent_turn_limit: limit })
        }
        onDelete={() => removeRoom.mutate()}
        actions={
          isMobile && (
            <>
              <button
                type="button"
                onClick={() => setMobileSheet("stage")}
                aria-label="公屏"
                className="relative shrink-0 text-muted-foreground hover:text-foreground"
              >
                <MonitorUp size={14} />
                {room.stage && (
                  <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setMobileSheet("members")}
                aria-label="成员与文件"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <Users size={14} />
              </button>
            </>
          )
        }
      />
      <div className="min-h-0 flex-1">
        <ConversationPane
          roomId={roomId}
          members={room.members}
          paused={room.agent_paused}
          onOpenFile={showFile}
          onMessages={setMessages}
        />
      </div>
    </div>
  )
  const stagePane = (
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
  )
  const membersPanel = (
    <MembersAndFilesPanel
      roomId={roomId}
      members={room.members}
      createdBy={room.created_by}
      onOpenFile={showFile}
      onShare={(fileName) => share.mutate(fileName)}
      onOpenMember={setOpenedMemberId}
    />
  )
  const closeMobileSheet = (open: boolean) => {
    if (!open) setMobileSheet(null)
  }

  return (
    <>
      {isMobile ? (
        <>
          {conversation}
          <MobileRoomSheet
            side="full"
            title="公屏"
            open={mobileSheet === "stage"}
            onOpenChange={closeMobileSheet}
          >
            {stagePane}
          </MobileRoomSheet>
          <MobileRoomSheet
            side="right"
            title="成员与文件"
            open={mobileSheet === "members"}
            onOpenChange={closeMobileSheet}
          >
            {membersPanel}
          </MobileRoomSheet>
        </>
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          defaultLayout={defaultLayout}
          onLayoutChanged={onLayoutChanged}
        >
          <ResizablePanel id="gc-conversation" style={{ overflow: "hidden" }} defaultSize="34%" minSize="22%">
            {conversation}
          </ResizablePanel>

          <PanelSeparator disableDoubleClick />

          <ResizablePanel id="gc-stage" style={{ overflow: "hidden" }} defaultSize="44%" minSize="25%">
            {stagePane}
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
            {membersPanel}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {openedMember && (
        <MemberDetailDialog
          member={openedMember}
          messages={messages}
          onOpenFile={showFile}
          onClose={() => setOpenedMemberId(null)}
        />
      )}
    </>
  )
}
