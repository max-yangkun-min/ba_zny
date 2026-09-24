import { getSocket } from "@/agent"
import {
  latestSeq,
  listMessages,
  mergeMessages,
  type ChatRoomMessage,
} from "@/lib/chat-rooms-api"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"

/**
 * 房间消息：订阅实时广播，按 seq 补拉并合并。
 *
 * 返回当前消息列表，以及把新消息（比如自己刚发出的那条）合并进来的 `applyIncoming`。
 */
export function useRoomMessages(roomId: string) {
  const queryClient = useQueryClient()
  const [messages, setMessages] = useState<ChatRoomMessage[]>([])
  // 补拉游标放 ref：广播 handler 是 effect 里注册一次的闭包，读 state 会读到旧值。
  const seenSeqRef = useRef(0)

  const applyIncoming = useCallback((incoming: ChatRoomMessage[]) => {
    setMessages((prev) => {
      const merged = mergeMessages(prev, incoming)
      seenSeqRef.current = latestSeq(merged)
      return merged
    })
  }, [])

  /**
   * 从自己见过的位置补齐。断线重连、订阅空档、广播丢失都走这一条。
   *
   * ``after`` 是「从旧到新」升序取，所以拿到的总是**最老**的一页。首次打开一个
   * 超过一页的房间时，只取一页会停在最早的 200 条，而当前正在说的话完全看不到——
   * 之后每来一条广播也只会把窗口往前推一格，很难自己追上来。
   *
   * 所以一直翻到服务端给的 ``latest_seq``：没追平时继续取下一页，追平就停。上限
   * 只是防御服务端异常（比如 latest_seq 算错）时不会无限循环。
   */
  const catchUp = useCallback(async () => {
    const PAGE = 200
    // 最多翻 50 页（1 万条）。正常房间一两页就到头，这个上限只在服务端
    // latest_seq 异常时生效。
    for (let i = 0; i < 50; i += 1) {
      const page = await listMessages(roomId, {
        after: seenSeqRef.current,
        limit: PAGE,
      })
      if (page.items.length === 0) break
      applyIncoming(page.items)
      // 追平最新，或者这一页没取满（已经到头）。
      if (latestSeq(page.items) >= page.latest_seq || page.items.length < PAGE) break
    }
  }, [applyIncoming, roomId])

  useEffect(() => {
    const socket = getSocket()
    socket.subscribeChatRoom(roomId)

    const offMessage = socket.onChatRoomMessage((event) => {
      if (event.room_id !== roomId) return
      // 广播那条本身就是完整投影，但仍走一次补拉：它不一定紧接着我们见过的那条，
      // 补拉能把空档一起填上；mergeMessages 按 seq 去重，重复拿到没有副作用。
      void catchUp()
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId, "files"] })
    })
    const offMembers = socket.onChatRoomMembersChanged((event) => {
      if (event.room_id !== roomId) return
      queryClient.invalidateQueries({ queryKey: ["chat-room", roomId] })
    })
    // 自己被移出空间：服务端已经把我们踢出实时房间了，这里把界面同步过去，
    // 否则会停在一个已经没有权限的页面上继续看着旧消息。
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
