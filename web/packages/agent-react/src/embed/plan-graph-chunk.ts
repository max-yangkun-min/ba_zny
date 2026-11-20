import { createPlanGraph } from "../chat/plan/PlanGraph"

// The embed uses classic scripts so a host can load them across origins
// under the same conditions as blade-agent.js.
const script = document.currentScript as (HTMLScriptElement & { createPlanGraph?: typeof createPlanGraph }) | null
if (script) script.createPlanGraph = createPlanGraph
