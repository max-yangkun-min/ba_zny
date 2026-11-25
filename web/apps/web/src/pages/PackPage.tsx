import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation, useParams } from "wouter"
import { useWebAppearance } from "@/agent/theme/use-web-appearance"
import { attachPackPageBridge } from "@blade-hq/agent-client"
import { getClient } from "@/agent/api/client"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"

export function PackPage() {
  const frame = useRef<HTMLIFrameElement>(null)
  const { theme, styleTheme } = useWebAppearance()
  const postAppearance = useCallback(() => {
    const computed = getComputedStyle(document.documentElement)
    const colors = Object.fromEntries(["background", "foreground", "card", "muted", "muted-foreground", "border", "primary", "primary-foreground", "accent", "swf-danger", "swf-warning"].map((name) => [name, computed.getPropertyValue(`--${name}`).trim()]))
    frame.current?.contentWindow?.postMessage({ type: "blade:pack:theme", theme, styleTheme, colors }, "*")
  }, [theme, styleTheme])
  const [, navigate] = useLocation()
  const { name, component } = useParams<{ name: string; component: string }>()
  const userId = useAuthStore((state) => state.user?.id)
  const profile = usePackProfileStore((state) => state.profile)
  const entry = profile?.regions.nav?.find((c) => c.kind === "iframe" && c.pack === name && c.id === component)
  const missingPage = profile !== null && !entry
  const [content, setContent] = useState<{ key: string; html: string } | null>(null)
  const [error, setError] = useState(false)
  const key = `${userId}:${profile?.version}:${name}:${component}`
  const entryPath = entry?.entry
  // Profile reconnects replace object identities without changing authority.
  // Keep the bridge (and its page-owned subscriptions) for the same values.
  const collectionsKey = JSON.stringify(profile?.agent.collections.filter((c) => c.pack === name).map((c) => c.name) ?? [])
  useEffect(() => {
    setError(false)
    if (!entry?.entry || !name) return
    const controller = new AbortController()
    void getClient().packs.file(name, entry.entry, { signal: controller.signal }).then((html) => {
      if (!controller.signal.aborted) setContent({ key, html })
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [entry?.entry, name, key])
  useEffect(() => {
    if (!userId || !name || !entryPath || content?.key !== key || !frame.current?.contentWindow) return
    return attachPackPageBridge({
      client: getClient(), frame: frame.current.contentWindow, pack: name,
      collections: JSON.parse(collectionsKey) as string[],
      openSession: (sid) => navigate(`/chat/${encodeURIComponent(sid)}`),
    })
  }, [userId, name, entryPath, key, content?.key, collectionsKey, navigate])
  useEffect(() => { if (content) postAppearance() }, [postAppearance, content])
  useEffect(() => {
    if (missingPage) navigate("/chat", { replace: true })
  }, [missingPage, navigate])
  if (!profile) return <p className="p-6 text-muted-foreground">正在加载界面设置...</p>
  if (!entry) return null
  if (error) return <p role="alert" className="p-6">页面暂时无法打开，请稍后再试。</p>
  if (content?.key !== key) return <p className="p-6 text-muted-foreground">正在加载页面...</p>
  return <iframe ref={frame} key={key} onLoad={() => { frame.current?.contentWindow?.postMessage({ type: "blade:pack:ready" }, "*"); postAppearance() }} title={entry.title} className="h-full w-full border-0" srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">${content.html}`} sandbox="allow-scripts" referrerPolicy="no-referrer" />
}
