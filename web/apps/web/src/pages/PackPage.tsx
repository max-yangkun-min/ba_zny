import { toast } from "sonner"
import { useEffect } from "react"
import { useLocation, useParams } from "wouter"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useSessionStore } from "@/agent/stores/session-store"
import { PackFrame } from "@/components/pack/PackFrame"

export function PackPage() {
  const [, navigate] = useLocation()
  const { name, component } = useParams<{ name: string; component: string }>()
  const profile = usePackProfileStore((state) => state.profile)
  const sessionId = useSessionStore((state) => state.activeSessionId)
  const entry = profile?.regions.nav?.find((item) => item.kind === "iframe" && item.pack === name && item.id === component)
  const missingPage = Boolean(profile && !entry)
  useEffect(() => {
    if (missingPage) {
      toast.info("这个小程序当前不可用", { id: "miniapp-unavailable" })
      navigate("/chat", { replace: true })
    }
  }, [missingPage, navigate])
  if (!profile) return <p className="p-6 text-muted-foreground">正在加载界面设置...</p>
  return entry ? <PackFrame component={entry} sessionId={sessionId ?? null} /> : null
}
