import { useCallback, useRef } from "react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import type { ProfileComponent } from "@blade-hq/agent-client"
import { createEmptyChat } from "@/components/home/use-create-session"
import { NAV_TABS, packPageHref } from "@/lib/nav-tabs"
import { sendSessionMessage } from "../runtime/session-actions"
import { buildMessageContent } from "../lib/chat"
import { composerChannels } from "@blade-hq/agent-react/internal"
import { useAuthStore } from "../stores/auth-store"
import { usePackProfileStore } from "../stores/pack-profile-store"

export function usePackAction() {
  const [, navigate] = useLocation()
  const busy = useRef(false)
  return useCallback(async (component: ProfileComponent) => {
    const { action, pack } = component
    if (!action || !pack || busy.current) return
    const { user, authEpoch } = useAuthStore.getState()
    if (!user) return
    const current = () => {
      const state = useAuthStore.getState()
      return state.user?.id === user.id && state.authEpoch === authEpoch && !state.loggingOut
    }
    busy.current = true
    try {
      if (action.type === "open") {
        const native = NAV_TABS.find((tab) => `nav.${tab.id}` === action.target)
        if (native) {
          navigate(native.href)
          return
        }
        const page = usePackProfileStore.getState().profile?.regions.nav?.find(
          (item) => item.id === action.target && item.kind === "iframe" && item.pack === pack,
        )
        if (!page) throw new Error("此页面已停用")
        navigate(packPageHref(pack, page.id))
        return
      }
      if (action.type !== "new_chat") return
      const id = await createEmptyChat()
      if (!id || !current()) return
      const prompt = action.prompt ?? ""
      let sent = false
      try {
        if (action.send && prompt) sent = await sendSessionMessage(id, buildMessageContent(prompt, []))
      } finally {
        if (current()) {
          if (!sent && prompt) composerChannels.setRewindDraft(id, prompt)
          navigate(`/chat/${encodeURIComponent(id)}`)
        }
      }
      if (action.send && !sent) throw new Error("消息未发送，已保留草稿")
    } catch (error) {
      if (current()) toast.error(error instanceof Error ? error.message : "操作暂时无法完成")
    } finally {
      busy.current = false
    }
  }, [navigate])
}
