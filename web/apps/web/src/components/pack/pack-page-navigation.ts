import { findCachedSession } from "@/agent/runtime/session-cache"
import { isGeneralChatSolutionId } from "@/components/session/session-list-utils"
import { MOBILE_BREAKPOINT_QUERY } from "@/hooks/use-is-mobile"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useSessionStore } from "@/agent/stores/session-store"
import { useUiStore } from "@/agent/stores/ui-store"
import { packPageHref, resolveNavEntries } from "@/lib/nav-tabs"

export function openPackPageTarget(pack: string, target: string, navigate: (href: string) => void): boolean {
  const profile = usePackProfileStore.getState().profile
  if (!profile) return false
  if (target === "fixed.chat" && profile.regions.fixed?.some((component) => component.id === target)) {
    navigate("/chat")
    return true
  }

  const entry = profile.regions.nav?.find((component) => component.id === target)
  if (entry?.pack === pack && entry.kind === "iframe") {
    navigate(packPageHref(pack, target))
    return true
  }
  if (entry && !entry.pack) {
    const { hubEnabled } = useRuntimeFeaturesStore.getState()
    const native = resolveNavEntries(profile, { hubEnabled })
      .flatMap((tab) => "tabs" in tab ? tab.tabs : [tab])
      .find((tab) => tab.kind === "builtin" && `nav.${tab.id}` === target)
    if (native) {
      navigate(native.href)
      return true
    }
  }

  const right = profile.regions.right?.find((component) => component.id === target && component.pack === pack && component.kind === "iframe")
  if (!right) return false
  const sid = useSessionStore.getState().activeSessionId
  const session = findCachedSession(sid)
  if (!sid || session?.scheduled_task_id || (session?.solution_id && !isGeneralChatSolutionId(session.solution_id))) {
    throw new Error("请先打开普通对话，再打开右侧页签")
  }
  const params = new URLSearchParams({ right_panel: right.id })
  navigate(`/chat/${encodeURIComponent(sid)}?${params}`)
  if (!window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches) {
    useUiStore.getState().setRightPanelCollapsed(false)
  }
  return true
}
