/**
 * 协同。
 *
 * `/group-chat` 房间列表，`/group-chat/:roomId` 房间内。
 *
 * 房间只显示谁说了什么——智能体的工具调用和思考留在它自己的运行现场，不往这里
 * 同步。见 docs/specs/260901-chat-rooms/design.md。
 */
import {
  PanelSeparator,
  safeLayoutStorage,
  useCollapsiblePanel,
} from "@/components/layout/ResizeHandle"
import {
  ResizablePanel,
  ResizablePanelGroup,
  useDefaultLayout,
} from "@blade-hq/ui/composites/resizable"
import { useMobileViewportHeight } from "@/components/mobile/use-mobile-viewport-height"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { PanelLeft, Users } from "lucide-react"
import { useState } from "react"
import { MobileRoomSheet } from "./group-chat/MobileRoomSheet"
import { RoomListPanel } from "./group-chat/RoomListPanel"
import { RoomWorkspace } from "./group-chat/RoomWorkspace"

export function GroupChatPage({ params }: { params?: { roomId?: string } }) {
  const roomId = params?.roomId
  const isMobile = useIsMobile()
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const leftPanel = useCollapsiblePanel({
    panelId: "gc-rooms",
    open: !leftCollapsed,
    onOpenChange: (open) => setLeftCollapsed(!open),
  })
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: "group-chat-shell",
    storage: safeLayoutStorage,
  })

  if (isMobile) return <MobileGroupChat roomId={roomId} />

  return (
    // h-screen 而不是 h-full：路由直接挂在这里，没有定高的父级，h-full 会塌成 0。
    // overflow-hidden 让滚动只发生在各个面板内部，页面本身不出现滚动条。
    <div className="flex h-screen min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <div className="flex shrink-0 items-center gap-2 border-b border-sidebar-border bg-sidebar-bg px-2 py-1.5 text-sidebar-foreground">
        <button
          type="button"
          onClick={() =>
            setLeftCollapsed((collapsed) => !collapsed)
          }
          aria-label={leftCollapsed ? "展开协同空间列表" : "收起协同空间列表"}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground"
        >
          <PanelLeft size={16} />
        </button>
        <Users size={15} className="shrink-0 opacity-70" />
        <span className="text-sm font-medium">协同</span>
      </div>

      <div className="min-h-0 flex-1">
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          defaultLayout={defaultLayout}
          onLayoutChanged={(layout, meta) => {
            onLayoutChanged(layout, meta)
            leftPanel.onLayoutChanged(layout, meta)
          }}
        >
          <ResizablePanel
            panelRef={leftPanel.panelRef}
            id="gc-rooms"
            style={{ overflow: "hidden" }}
            defaultSize="16%"
            minSize="12%"
            collapsedSize={0}
            collapsible
          >
            <RoomListPanel currentRoomId={roomId} />
          </ResizablePanel>

          <PanelSeparator disableDoubleClick disabled={leftCollapsed} />

          <ResizablePanel id="gc-body" style={{ overflow: "hidden" }} minSize="40%">
            {roomId ? (
              // key：换房间时消息、草稿、大屏选中一起归零，不用手写一堆 reset，
              // 也不会漏掉某个 state。
              <RoomWorkspace key={roomId} roomId={roomId} />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Users size={32} className="opacity-30" />
                <p>从左边选一个协同空间，或者新建一个。</p>
              </div>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </div>
  )
}

/**
 * 手机宽度：一次只显示一栏。没选房间时整页是房间列表，进了房间整页是对话，
 * 房间列表收进左侧抽屉（和聊天页的历史对话抽屉一样）。
 */
function MobileGroupChat({ roomId }: { roomId?: string }) {
  const shellRef = useMobileViewportHeight<HTMLDivElement>()
  // 记下抽屉是在哪个房间打开的：在抽屉里点了别的房间，roomId 一变抽屉就自然关上，
  // 不用再往房间列表里塞一个"选完了"的回调。
  const [roomsOpenIn, setRoomsOpenIn] = useState<string | null>(null)

  return (
    <div
      ref={shellRef}
      className="mobile-shell flex min-h-0 flex-col overflow-hidden bg-background text-foreground"
    >
      <header className="flex shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar-bg px-1 text-sidebar-foreground">
        {roomId ? (
          <button
            type="button"
            onClick={() => setRoomsOpenIn(roomId)}
            aria-label="展开协同空间列表"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted-foreground"
          >
            <PanelLeft size={20} />
          </button>
        ) : (
          <span className="w-2" />
        )}
        <Users size={15} className="shrink-0 opacity-70" />
        <span className="py-3 text-sm font-medium">协同</span>
      </header>

      <main className="min-h-0 flex-1">
        {roomId ? <RoomWorkspace key={roomId} roomId={roomId} /> : <RoomListPanel />}
      </main>

      {roomId && (
        <MobileRoomSheet
          side="left"
          title="协同空间"
          open={roomsOpenIn === roomId}
          onOpenChange={(open) => setRoomsOpenIn(open ? roomId : null)}
        >
          <RoomListPanel currentRoomId={roomId} />
        </MobileRoomSheet>
      )}
    </div>
  )
}
