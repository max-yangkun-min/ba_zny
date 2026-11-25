import { attachPackPageBridge, postPackPageContext, type PackPermission, type ProfileComponent } from "@blade-hq/agent-client"
import { skipToken, useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { getClient } from "@/agent/api/client"
import { packPageSessionEvents } from "./pack-page-session-events"
import { sendPackSessionMessage } from "./pack-page-send"
import { openPackPageTarget } from "./pack-page-navigation"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useWebAppearance } from "@/agent/theme/use-web-appearance"

export function PackFrame({ component, sessionId, onReady }: {
  component: ProfileComponent
  sessionId: string | null
  onReady?: () => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const { theme, styleTheme } = useWebAppearance()
  const [, navigate] = useLocation()
  const userId = useAuthStore((state) => state.user?.id)
  const name = component.pack
  const entry = component.entry
  const packageVersion = usePackProfileStore((state) => state.profile?.packs.find((pack) => pack.name === name)?.version)
  const collectionsKey = usePackProfileStore((state) => JSON.stringify(
    state.profile?.agent.collections.filter((collection) => collection.pack === name).map((collection) => collection.name) ?? [],
  ))
  const permissionsKey = usePackProfileStore((state) => JSON.stringify(
    state.profile?.miniapps?.find((pack) => pack.name === name)?.permissions ?? [],
  ))
  const catalogKey = usePackProfileStore((state) => JSON.stringify(state.profile?.permission_catalog ?? []))
  const key = JSON.stringify([userId, name, packageVersion, component.id, entry])
  const html = useQuery({
    queryKey: ["pack-page-html", userId, name, packageVersion, entry],
    queryFn: userId && name && entry
      ? ({ signal }) => getClient().packs.file(name, entry, { signal })
      : skipToken,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const contentReady = html.data !== undefined
  const failed = !name || !entry || html.isError
  useEffect(() => {
    if (failed || loadedKey === key) onReady?.()
  }, [failed, key, loadedKey, onReady])
  const postAppearance = useCallback(() => {
    const computed = getComputedStyle(document.documentElement)
    const colors = Object.fromEntries(["background", "foreground", "card", "muted", "muted-foreground", "border", "primary", "primary-foreground", "accent", "swf-danger", "swf-warning"].map((color) => [color, computed.getPropertyValue(`--${color}`).trim()]))
    frame.current?.contentWindow?.postMessage({ type: "blade:pack:theme", theme, styleTheme, colors }, "*")
  }, [theme, styleTheme])

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebind when the keyed iframe is replaced
  useEffect(() => {
    const target = frame.current?.contentWindow
    if (!userId || !name || !contentReady || !target) return
    const client = getClient()
    return attachPackPageBridge({
      client,
      frame: target,
      pack: name,
      collections: JSON.parse(collectionsKey) as string[],
      permissions: JSON.parse(permissionsKey) as PackPermission[],
      permissionCatalog: JSON.parse(catalogKey) as PackPermission[],
      openSession: (sid) => navigate(`/chat/${encodeURIComponent(sid)}`),
      openPage: (target) => openPackPageTarget(name, target, navigate),
      sessionEvents: packPageSessionEvents(client),
      sessions: {
        create: (input, signal) => client.packs.createSession(name, input, { signal }),
        send: (sid, message, signal, requestId) => sendPackSessionMessage(userId, name, sid, message, signal, requestId),
      },
    })
  }, [userId, name, key, contentReady, collectionsKey, permissionsKey, catalogKey, navigate])

  useEffect(() => {
    const target = frame.current?.contentWindow
    if (!userId || !name || loadedKey !== key || !target) return
    const controller = new AbortController()
    void postPackPageContext(getClient(), target, name, sessionId, controller.signal)
    return () => controller.abort()
  }, [userId, name, key, loadedKey, sessionId])

  useEffect(() => {
    if (contentReady) postAppearance()
  }, [postAppearance, contentReady])

  if (failed) return <p role="alert" className="p-6">页面暂时无法打开，请稍后再试。</p>
  if (!contentReady) return <p className="p-6 text-muted-foreground">正在加载页面...</p>
  return <iframe ref={frame} key={key} onLoad={() => {
    const profile = usePackProfileStore.getState().profile
    const current = profile?.miniapps?.find((app) => app.name === name)
    const sessionAppTitles = current?.permissions?.some(({ name }) => name === "sessions.read")
      ? profile?.miniapps?.map(({ name, title }) => ({ name, title }))
      : undefined
    frame.current?.contentWindow?.postMessage({
      type: "blade:pack:ready",
      ...(sessionAppTitles ? { session_app_titles: sessionAppTitles } : {}),
    }, "*")
    postAppearance()
    setLoadedKey(key)
  }} title={component.title} className="h-full w-full border-0" srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">${html.data}`} sandbox="allow-scripts" referrerPolicy="no-referrer" />
}
