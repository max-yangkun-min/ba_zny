import { getSocket } from "@/agent"
import {
  latestSeq,
  listMessages,
  mergeMessages,
  type ChatRoomMessage,
} from "@/lib/chat-rooms-api"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"

export function useRoomMessages(roomId: string) {
  const queryClient = useQueryClient()
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  const seenSeqRef = useRef(0)

  const applyIncoming = useCallback((incoming: ChatRoomMessage[]) => {
    setMessages((prev) => {
      const merged = mergeMessages(prev, incoming)
      seenSeqRef.current = latestSeq(merged)
      return merged
    })
  }, [])

  const catchUp = useCallback(async () => {
    const PAGE = 200
    for (let i = 0; i < 50; i += 1) {
      const page = await listMessages(roomId, {
        after: seenSeqRef.current,
        limit: PAGE,
      })
      if (page.items.length === 0) break
      applyIncoming(page.items)
      if (latestSeq(page.items) >= page.latest_seq || page.items.length < PAGE) break
    }
  }, [applyIncoming, roomId])

  useEffect(() => {
    const socket = getSocket()
    socket.subscribeChatRoom(roomId)

    const offMessage = socket.onChatRoomMessage((event) => {
      if (event.room_id !== roomId) return
      void catchUp()
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId, "files"] })
    })
    const offMembers = socket.onChatRoomMembersChanged((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    })
    const offEvicted = socket.onChatRoomEvicted((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
      queryClient.invalidateQueries({ queryKey: ["chat-rooms"] })
    })
    void catchUp()

    return () => {
      offMessage()
      offMembers()
      offEvicted()
      socket.unsubscribeChatRoom(roomId)
    }
  }, [catchUp, queryClient, roomId])

  return { messages, applyIncoming }
}
