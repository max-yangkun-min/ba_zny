import { useConfigStore } from "@/stores/config-store"
import { useAuthStore } from "@agent/core"
import type { ComponentType } from "react"
import { Suspense, lazy, useEffect, useRef, useState } from "react"
import { Redirect, Route, Switch, useRoute } from "wouter"

const params = new URLSearchParams(location.search)
const isEmbed = params.get("mode") === "embed"
const embedSessionId = params.get("session_id")

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const ChatRouteBridge = lazyNamed(
  () => import("./components/layout/ChatRouteBridge"),
  "ChatRouteBridge",
)
const ChatDevPage = lazyNamed(() => import("./pages/ChatDevPage"), "ChatDevPage")
const EmbedView = lazyNamed(() => import("./pages/EmbedView"), "EmbedView")
const GisSessionRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisSessionRoute")
const GisLandingRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisLandingRoute")
const HomePage = lazyNamed(() => import("./pages/HomePage"), "HomePage")
const LicenseView = lazyNamed(() => import("./pages/LicenseView"), "LicenseView")
const LoginPage = lazyNamed(() => import("./pages/LoginPage"), "LoginPage")
const SolutionShell = lazyNamed(() => import("./layouts/SolutionShell"), "SolutionShell")
const SkillsPage = lazyNamed(
  () => import("./components/studio/skills/SkillsPage"),
  "SkillsPage",
)
const VibeCodingPage = lazyNamed(
  () => import("./components/studio/vibe-coding/VibeCodingPage"),
  "VibeCodingPage",
)
const MemoriesPage = lazyNamed(() => import("./pages/MemoriesPage"), "MemoriesPage")
const PlanDevPage = lazyNamed(() => import("./pages/PlanDevPage"), "PlanDevPage")
const SharePage = lazyNamed(() => import("./pages/SharePage"), "SharePage")
const ShipAttackPage = lazyNamed(() => import("./pages/ShipAttackPage"), "ShipAttackPage")
const SkillTestPage = lazyNamed(() => import("./pages/SkillTestPage"), "SkillTestPage")
const EnvPage = lazyNamed(() => import("./pages/EnvPage"), "EnvPage")
const isSharePath = location.pathname.startsWith("/share/")
const HistoryPage = lazyNamed(() => import("./pages/HistoryPage"), "HistoryPage")

export function App() {
  const configInitialized = useConfigStore((s) => s.initialized)
  const hydrateFromCookie = useAuthStore((s) => s.hydrateFromCookie)
  const [bootstrapped, setBootstrapped] = useState(false)
  const bootStartedRef = useRef(false)

  useEffect(() => {
    if (!configInitialized || bootStartedRef.current) {
      return
    }
    bootStartedRef.current = true
    let active = true
    if (isSharePath) {
      setBootstrapped(true)
      return () => {
        active = false
      }
    }
    void hydrateFromCookie().finally(() => {
      if (active) {
        setBootstrapped(true)
      }
    })
    return () => {
      active = false
    }
  }, [configInitialized, hydrateFromCookie])

  if (!bootstrapped) {
    return <AppLoading />
  }

  return (
    <Suspense fallback={<AppLoading />}>
      <Switch>
        <Route path="/share/:token" component={ShareRoute} />
        <Route path="/plan-dev" component={PlanDevPage} />
        <Route path="/chat-dev" component={ChatDevPage} />
        <Route path="/studio/skill-editor" component={SkillsPage} />
        <Route path="/studio/vibe-coding" component={VibeCodingPage} />
        <Route>{() => <MainApp />}</Route>
      </Switch>
    </Suspense>
  )
}

function ShareRoute() {
  const [matched, params] = useRoute("/share/:token")
  const token = matched ? params?.token : null

  if (!token) {
    return <Redirect to="/chat" />
  }

  return <SharePage token={token} />
}

function MainApp() {
  const user = useAuthStore((s) => s.user)

  if (!user) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  return (
    <Switch>
      <Route path="/memories" component={MemoriesPage} />
      <Route path="/ship-attack" component={ShipAttackPage} />
      <Route path="/skill_test" component={SkillTestPage} />
      <Route path="/env" component={EnvPage} />
      <Route path="/history/:sessionId" component={HistoryPage} />
      <Route path="/license" component={LicenseView} />
      <Route path="/gis/:sessionId" component={GisSessionRoute} />
      <Route path="/gis" component={GisLandingRouteComponent} />
      <Route path="/sol/:solutionId/sess/:sessionId" component={SolutionShell} />
      <Route path="/chat/:sessionId" component={ChatSessionRoute} />
      <Route path="/chat" component={HomePage} />
      <Route>
        <Redirect to="/chat" />
      </Route>
    </Switch>
  )
}

function ChatSessionRoute() {
  const [matched, params] = useRoute("/chat/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  if (!sessionId) {
    return <Redirect to="/chat" />
  }

  return <ChatRouteBridge sessionId={sessionId} />
}

function GisSessionRoute() {
  const [matched, params] = useRoute("/gis/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  if (!sessionId) {
    return <Redirect to="/chat" />
  }

  return <GisSessionRouteComponent />
}

function AppLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载页面中...</p>
    </div>
  )
}
