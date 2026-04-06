import { useAuthStore } from "@agent/core"
import type { ComponentType } from "react"
import { Suspense, lazy } from "react"
import { Route, Switch } from "wouter"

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

const AppShell = lazyNamed(() => import("./components/layout/AppShell"), "AppShell")
const ChatDevPage = lazyNamed(() => import("./pages/ChatDevPage"), "ChatDevPage")
const EmbedView = lazyNamed(() => import("./pages/EmbedView"), "EmbedView")
const LicenseView = lazyNamed(() => import("./pages/LicenseView"), "LicenseView")
const LoginPage = lazyNamed(() => import("./pages/LoginPage"), "LoginPage")
const StudioPage = lazyNamed(() => import("./pages/StudioPage"), "StudioPage")
const PlanDevPage = lazyNamed(() => import("./pages/PlanDevPage"), "PlanDevPage")
const ShipAttackPage = lazyNamed(() => import("./pages/ShipAttackPage"), "ShipAttackPage")
const SkillCreatorPage = lazyNamed(() => import("./pages/SkillCreatorPage"), "SkillCreatorPage")
const SkillTestPage = lazyNamed(() => import("./pages/SkillTestPage"), "SkillTestPage")

export function App() {
  return (
    <Suspense fallback={<AppLoading />}>
      <Switch>
        <Route path="/plan-dev" component={PlanDevPage} />
        <Route path="/chat-dev" component={ChatDevPage} />
        <Route path="/studio" component={StudioPage} />
        <Route path="/studio/skill-editor/:id" component={SkillCreatorPage} />
        <Route path="/studio/:rest*" component={StudioPage} />
        <Route>{() => <MainApp />}</Route>
      </Switch>
    </Suspense>
  )
}

function MainApp() {
  const token = useAuthStore((s) => s.token)

  if (!token) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  return (
    <Switch>
      <Route path="/ship-attack" component={ShipAttackPage} />
      <Route path="/skill_test" component={SkillTestPage} />
      <Route path="/license" component={LicenseView} />
      <Route component={AppShell} />
    </Switch>
  )
}

function AppLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载页面中...</p>
    </div>
  )
}
