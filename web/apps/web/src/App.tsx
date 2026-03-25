import { useAuthStore } from "@agent/core"
import { Route, Switch } from "wouter"
import { AppShell } from "./components/layout/AppShell"
import { ChatDevPage } from "./pages/ChatDevPage"
import { EmbedView } from "./pages/EmbedView"
import { LicenseView } from "./pages/LicenseView"
import { LoginPage } from "./pages/LoginPage"
import { PlanDevPage } from "./pages/PlanDevPage"
import { ShipAttackPage } from "./pages/ShipAttackPage"

const params = new URLSearchParams(location.search)
const isEmbed = params.get("mode") === "embed"
const embedSessionId = params.get("session_id")

export function App() {
  return (
    <Switch>
      <Route path="/plan-dev" component={PlanDevPage} />
      <Route path="/chat-dev" component={ChatDevPage} />
      <Route>{() => <MainApp />}</Route>
    </Switch>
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
      <Route path="/license" component={LicenseView} />
      <Route component={AppShell} />
    </Switch>
  )
}
