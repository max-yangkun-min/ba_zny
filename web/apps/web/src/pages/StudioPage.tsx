import { Route, Redirect, Switch } from "wouter"
import { StudioLayout } from "../components/studio/StudioLayout"
import { DatabasesPage } from "../components/studio/databases/DatabasesPage"
import { ToolsPage } from "../components/studio/tools/ToolsPage"
import { KnowledgePage } from "../components/studio/knowledge/KnowledgePage"
import { AgentsPage } from "../components/studio/agents/AgentsPage"
import { SkillsPage } from "../components/studio/skills/SkillsPage"
import { ScenesPage } from "../components/studio/scenes/ScenesPage"
import { EnvPage } from "../components/studio/env/EnvPage"

export function StudioPage() {
  return (
    <StudioLayout>
      <Switch>
        <Route path="/studio/skills" component={SkillsPage} />
        <Route path="/studio/tools" component={ToolsPage} />
        <Route path="/studio/scenes" component={ScenesPage} />
        <Route path="/studio/databases" component={DatabasesPage} />
        <Route path="/studio/knowledge" component={KnowledgePage} />
        <Route path="/studio/agents" component={AgentsPage} />
        <Route path="/studio/env" component={EnvPage} />
        <Route>
          <Redirect to="/studio/scenes" />
        </Route>
      </Switch>
    </StudioLayout>
  )
}
