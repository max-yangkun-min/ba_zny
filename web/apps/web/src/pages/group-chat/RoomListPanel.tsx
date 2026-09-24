import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { createRoom, listRooms } from "@/lib/chat-rooms-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Plus, Users } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"

// ---------------------------------------------------------------------------
// 左栏：房间列表
// ---------------------------------------------------------------------------

export function RoomListPanel({ currentRoomId }: { currentRoomId?: string }) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [name, setName] = useState("")

  const { data, isLoading } = useQuery({ queryKey: ["chat-rooms"], queryFn: listRooms })
  const create = useMutation({
    mutationFn: (roomName: string) => createRoom(roomName),
    onSuccess: (room) => {
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
      setName("")
      navigate(`/group-chat/${room.id}`)
    },
  })

  const rooms = data?.items ?? []

  return (
    // 底色、边框、hover/active 都走 sidebar 那组 token，和 /chat 的侧栏是同一套；
    // 写死颜色的话换主题时只有这一块不跟着变。
    <div className="flex h-full min-h-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground">
      <div className="p-2">
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = name.trim()
            if (trimmed && !create.isPending) create.mutate(trimmed)
          }}
        >
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="新建协同空间"
            maxLength={64}
            className="min-w-0 flex-1 rounded-[8px] border border-sidebar-border bg-background px-2 py-1.5 text-sm outline-none focus:border-primary"
          />
          <button
            type="submit"
            disabled={!name.trim() || create.isPending}
            aria-label="新建协同空间"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground disabled:opacity-40"
          >
            {create.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Plus size={14} />
            )}
          </button>
        </form>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {isLoading ? (
          <div className="flex items-center gap-2 px-2 py-3 text-sm text-foreground/60">
            <Loader2 size={14} className="animate-spin" />
            加载中
          </div>
        ) : rooms.length === 0 ? (
          <p className="px-2 py-6 text-center text-sm text-foreground/60">
            还没有协同空间。
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {rooms.map((room) => (
              <li key={room.id}>
                <button
                  type="button"
                  onClick={() => navigate(`/group-chat/${room.id}`)}
                  className={`flex w-full items-center gap-2 rounded-[8px] px-2 py-2 text-left text-sm transition-colors ${
                    room.id === currentRoomId
                      ? "bg-sidebar-item-active font-medium text-foreground"
                      : "text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground"
                  }`}
                >
                  <Users size={15} className="shrink-0 opacity-70" />
                  <span className="truncate">{room.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="shrink-0 p-2">
        <SidebarUserFooter />
      </div>
    </div>
  )
}
