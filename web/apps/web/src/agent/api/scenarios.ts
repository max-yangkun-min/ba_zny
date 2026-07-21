import { ScenariosResource } from "./resources/scenarios"
import { getClient } from "./client"
export type * from "./resources/scenarios"
let inst: ScenariosResource | null = null
const r = (): ScenariosResource => {
  inst ??= new ScenariosResource(getClient())
  return inst
}
export const listQuickScenarios = (...args: Parameters<ScenariosResource["listQuickScenarios"]>) => r().listQuickScenarios(...args)
export const createQuickScenario = (...args: Parameters<ScenariosResource["createQuickScenario"]>) => r().createQuickScenario(...args)
export const deleteQuickScenario = (...args: Parameters<ScenariosResource["deleteQuickScenario"]>) => r().deleteQuickScenario(...args)
export const updateQuickScenario = (...args: Parameters<ScenariosResource["updateQuickScenario"]>) => r().updateQuickScenario(...args)
export const listBladeHubScenarioResources = (...args: Parameters<ScenariosResource["listBladeHubScenarioResources"]>) => r().listBladeHubScenarioResources(...args)
