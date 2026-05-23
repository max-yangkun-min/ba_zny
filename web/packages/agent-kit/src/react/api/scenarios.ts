import type { ScenariosResource } from "../../client/resources/scenarios"
import { getClient } from "./client"
export type * from "../../client/resources/scenarios"
const r = (): ScenariosResource => getClient().scenarios
export const listQuickScenarios = (...args: Parameters<ScenariosResource["listQuickScenarios"]>) => r().listQuickScenarios(...args)
export const createQuickScenario = (...args: Parameters<ScenariosResource["createQuickScenario"]>) => r().createQuickScenario(...args)
export const deleteQuickScenario = (...args: Parameters<ScenariosResource["deleteQuickScenario"]>) => r().deleteQuickScenario(...args)
export const updateQuickScenario = (...args: Parameters<ScenariosResource["updateQuickScenario"]>) => r().updateQuickScenario(...args)
export const listBladeHubScenarioResources = (...args: Parameters<ScenariosResource["listBladeHubScenarioResources"]>) => r().listBladeHubScenarioResources(...args)
