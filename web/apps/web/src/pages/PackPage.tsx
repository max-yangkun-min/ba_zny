import { useEffect, useState } from "react"
import { useParams } from "wouter"
import { getClient } from "@/agent/api/client"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"

export function PackPage() {
  const { name, component } = useParams<{ name: string; component: string }>()
  const userId = useAuthStore((state) => state.user?.id)
  const profile = usePackProfileStore((state) => state.profile)
  const entry = profile?.regions.nav?.find((c) => c.pack === name && c.id === component)
  const [content, setContent] = useState<{ key: string; html: string } | null>(null)
  const [error, setError] = useState(false)
  const key = `${userId}:${profile?.version}:${name}:${component}`
  useEffect(() => {
    setError(false)
    if (!entry?.entry || !name) return
    const controller = new AbortController()
    void getClient().packs.file(name, entry.entry, { signal: controller.signal }).then((html) => {
      if (!controller.signal.aborted) setContent({ key, html })
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [entry?.entry, name, key])
  if (!profile) return <p className="p-6 text-muted-foreground">正在加载界面设置...</p>
  if (!entry) return <p className="p-6 text-muted-foreground">此页面已停用。你可以在「我的百变」中重新启用。</p>
  if (error) return <p role="alert" className="p-6">页面暂时无法打开，请稍后再试。</p>
  if (content?.key !== key) return <p className="p-6 text-muted-foreground">正在加载页面...</p>
  return <iframe key={key} title={entry.title} className="h-full w-full border-0" srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">${content.html}`} sandbox="allow-scripts" referrerPolicy="no-referrer" />
}
