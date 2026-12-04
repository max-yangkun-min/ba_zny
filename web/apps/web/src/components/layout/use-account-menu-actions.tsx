import { useState } from "react"
import { useLocation } from "wouter"
import { useAuthStore } from "@/agent"
import { FEEDBACK_ROUTE } from "@/agent/routes"
import { feedbackSessionFromPath } from "@/lib/feedback-kinds"
import { AccountProfileDialog } from "./AccountProfileDialog"

export function useAccountMenuActions(closeMenu: () => void) {
  const user = useAuthStore((state) => state.user)
  const [location, navigate] = useLocation()
  const [profileUserId, setProfileUserId] = useState<string | null>(null)

  const openProfile = () => {
    if (!user) return
    closeMenu()
    setProfileUserId(user.id)
  }
  const openFeedback = () => {
    closeMenu()
    navigate(FEEDBACK_ROUTE, { state: { feedbackSessionId: feedbackSessionFromPath(location) } })
  }
  const profileDialog = user && profileUserId === user.id ? (
    <AccountProfileDialog
      key={user.id}
      displayName={user.display_name?.trim() || user.username?.trim() || "未登录"}
      username={user.username}
      onClose={() => setProfileUserId(null)}
    />
  ) : null

  return { openProfile, openFeedback, profileDialog }
}
