import {
  modelConfigApi,
  userModelConfigApi,
  type ModelCandidatesRequest,
  type ModelCandidatesResult,
  type ModelConfigProbe,
  type ModelConfigTestResult,
  type ApplyProbeRequest,
  type ProbeReport,
  type RuntimeModelConfigCollection,
  type UpdateRuntimeModelConfig,
  type UpdateRuntimeProvider,
} from "@/agent"

/**
 * The model-configuration calls a panel needs, independent of whose
 * configuration it edits.
 *
 * The user's own configuration mirrors the administrator's routes, so the panel
 * renders the same UI for both and only the calls differ. Administrator-only
 * operations are optional: the user surface has no platform default model and no
 * provider sync, and the panel hides the controls that would call them.
 */
export interface ModelConfigApi {
  get: () => Promise<RuntimeModelConfigCollection>
  createProvider: (provider: UpdateRuntimeProvider) => Promise<RuntimeModelConfigCollection>
  updateProvider: (
    providerId: string,
    provider: UpdateRuntimeProvider,
  ) => Promise<RuntimeModelConfigCollection>
  deleteProvider: (providerId: string) => Promise<RuntimeModelConfigCollection>
  createModel: (model: UpdateRuntimeModelConfig) => Promise<RuntimeModelConfigCollection>
  updateModel: (
    modelId: string,
    model: UpdateRuntimeModelConfig,
  ) => Promise<RuntimeModelConfigCollection>
  deleteModel: (modelId: string) => Promise<RuntimeModelConfigCollection>
  listCandidates: (config: ModelCandidatesRequest) => Promise<ModelCandidatesResult>
  test: (config: ModelConfigProbe) => Promise<ModelConfigTestResult>
  runProbeSuite: (config: ModelConfigProbe) => Promise<ProbeReport>
  applyProbeSuite: (request: ApplyProbeRequest) => Promise<RuntimeModelConfigCollection>
  /** Administrator only: sets the platform default model for new sessions. */
  setDefault?: (modelId: string) => Promise<RuntimeModelConfigCollection>
  /** Administrator only: re-reads every provider's model catalogue. */
  syncAllProviders?: () => Promise<RuntimeModelConfigCollection>
}

const adminApi: ModelConfigApi = {
  get: modelConfigApi.getRuntimeModelConfigs,
  createProvider: modelConfigApi.createRuntimeProvider,
  updateProvider: modelConfigApi.updateRuntimeProvider,
  deleteProvider: modelConfigApi.deleteRuntimeProvider,
  createModel: modelConfigApi.createRuntimeModelConfig,
  updateModel: modelConfigApi.updateRuntimeModelConfig,
  deleteModel: modelConfigApi.deleteRuntimeModelConfig,
  listCandidates: modelConfigApi.listModelCandidates,
  test: modelConfigApi.testRuntimeModelConfig,
  runProbeSuite: modelConfigApi.runModelProbeSuite,
  applyProbeSuite: modelConfigApi.applyModelProbeSuite,
  setDefault: modelConfigApi.setDefaultRuntimeModelConfig,
  syncAllProviders: modelConfigApi.syncAllRuntimeProviders,
}

const userApi: ModelConfigApi = {
  get: userModelConfigApi.get,
  createProvider: userModelConfigApi.createProvider,
  updateProvider: userModelConfigApi.updateProvider,
  deleteProvider: userModelConfigApi.deleteProvider,
  createModel: userModelConfigApi.createModel,
  updateModel: userModelConfigApi.updateModel,
  deleteModel: userModelConfigApi.deleteModel,
  listCandidates: userModelConfigApi.listCandidates,
  test: userModelConfigApi.test,
  runProbeSuite: (config) => userModelConfigApi.runProbeSuite(config),
  applyProbeSuite: (request) => userModelConfigApi.applyProbeSuite(request),
}

export const adminModelConfigApi: ModelConfigApi = adminApi
export const personalModelConfigApi: ModelConfigApi = userApi
