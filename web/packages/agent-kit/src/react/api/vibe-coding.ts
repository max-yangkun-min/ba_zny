import type { VibeCodingResource } from "../../client/resources/vibe-coding"
import { getClient } from "./client"
export type * from "../../client/resources/vibe-coding"
const r = (): VibeCodingResource => getClient().vibeCoding
export const createVibeCodingSession = (...args: Parameters<VibeCodingResource["createVibeCodingSession"]>) => r().createVibeCodingSession(...args)
export const listVibeCodingSessionInfos = (...args: Parameters<VibeCodingResource["listVibeCodingSessionInfos"]>) => r().listVibeCodingSessionInfos(...args)
export const getVibeCodingSessionDebugStatus = (...args: Parameters<VibeCodingResource["getVibeCodingSessionDebugStatus"]>) => r().getVibeCodingSessionDebugStatus(...args)
export const getVibeCodingSessionStatus = (...args: Parameters<VibeCodingResource["getVibeCodingSessionStatus"]>) => r().getVibeCodingSessionStatus(...args)
export const getVibeCodingDeployStatus = (...args: Parameters<VibeCodingResource["getVibeCodingDeployStatus"]>) => r().getVibeCodingDeployStatus(...args)
export const startVibeCodingService = (...args: Parameters<VibeCodingResource["startVibeCodingService"]>) => r().startVibeCodingService(...args)
export const stopVibeCodingService = (...args: Parameters<VibeCodingResource["stopVibeCodingService"]>) => r().stopVibeCodingService(...args)
export const updateVibeCodingDebugService = (...args: Parameters<VibeCodingResource["updateVibeCodingDebugService"]>) => r().updateVibeCodingDebugService(...args)
export const deployVibeCodingSession = (...args: Parameters<VibeCodingResource["deployVibeCodingSession"]>) => r().deployVibeCodingSession(...args)
export const listVibeCodingDeployVersions = (...args: Parameters<VibeCodingResource["listVibeCodingDeployVersions"]>) => r().listVibeCodingDeployVersions(...args)
export const startVibeCodingDeployService = (...args: Parameters<VibeCodingResource["startVibeCodingDeployService"]>) => r().startVibeCodingDeployService(...args)
export const stopVibeCodingDeployService = (...args: Parameters<VibeCodingResource["stopVibeCodingDeployService"]>) => r().stopVibeCodingDeployService(...args)
export const deleteVibeCodingDeployVersion = (...args: Parameters<VibeCodingResource["deleteVibeCodingDeployVersion"]>) => r().deleteVibeCodingDeployVersion(...args)
export const deleteVibeCodingSession = (...args: Parameters<VibeCodingResource["deleteVibeCodingSession"]>) => r().deleteVibeCodingSession(...args)
export const probeVibeCodingService = (...args: Parameters<VibeCodingResource["probeVibeCodingService"]>) => r().probeVibeCodingService(...args)
export const exportVibeCodingSession = (...args: Parameters<VibeCodingResource["exportVibeCodingSession"]>) => r().exportVibeCodingSession(...args)
export const importVibeCodingSession = (...args: Parameters<VibeCodingResource["importVibeCodingSession"]>) => r().importVibeCodingSession(...args)
