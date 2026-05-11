import { create } from "zustand"
import { getModelsConfig, type ModelOption } from "../api/models"
import { getUserPreference, setUserPreference } from "../api/user-preferences"

const PREFERRED_MODEL_KEY = "preferred_model"

interface ModelPreferencesState {
  preferredModel: string | null
  availableModels: ModelOption[]
  defaultModel: string
  loading: boolean
  initialized: boolean
  initialize: () => Promise<void>
  setPreferredModel: (modelId: string) => Promise<void>
  getEffectivePreferredModel: () => string
}

function resolveEffectiveModel(
  preferredModel: string | null,
  availableModels: ModelOption[],
  defaultModel: string,
) {
  const preferred = preferredModel?.trim()
  if (preferred && availableModels.some((model) => model.id === preferred)) {
    return preferred
  }
  return defaultModel
}

export const useModelPreferencesStore = create<ModelPreferencesState>((set, get) => ({
  preferredModel: null,
  availableModels: [],
  defaultModel: "",
  loading: false,
  initialized: false,

  initialize: async () => {
    if (get().loading) return
    set({ loading: true })
    try {
      const [modelsConfig, preferredModel] = await Promise.all([
        getModelsConfig(),
        getUserPreference(PREFERRED_MODEL_KEY),
      ])
      set({
        availableModels: modelsConfig.models,
        defaultModel: modelsConfig.default,
        preferredModel,
        initialized: true,
      })
    } catch {
      set({
        availableModels: [],
        defaultModel: "",
        preferredModel: null,
        initialized: true,
      })
    } finally {
      set({ loading: false })
    }
  },

  setPreferredModel: async (modelId: string) => {
    const previous = get().preferredModel
    set({ preferredModel: modelId })
    try {
      await setUserPreference(PREFERRED_MODEL_KEY, modelId)
    } catch (error) {
      set({ preferredModel: previous })
      throw error
    }
  },

  getEffectivePreferredModel: () => {
    const state = get()
    return resolveEffectiveModel(state.preferredModel, state.availableModels, state.defaultModel)
  },
}))
