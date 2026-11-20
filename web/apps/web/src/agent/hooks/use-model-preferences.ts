import { type InputModelPreferences, parseModelReasoningLevels } from "@blade-hq/agent-react/internal"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo } from "react"
import { useAuthStore } from "../stores/auth-store"
import { getModelsConfig, type ModelOption } from "../api/models"
import {
  setStartupPreferenceCache,
  startupPreferencesQueryKey,
  startupPreferencesQueryOptions,
  type StartupPreferences,
} from "../api/startup-preferences"
import { setUserPreference } from "../api/user-preferences"

const PREFERRED_MODEL_KEY = "preferred_model"
const MODEL_REASONING_LEVELS_KEY = "llm.model_thinking_preferences"
export const MODEL_CONFIG_QUERY_KEY = ["model-config"] as const

export function useModelConfig(): {
  models: ModelOption[]
  defaultModel: string
  thinkingAvailable: boolean
  unavailableProviderIds: string[]
  unavailableModelIds: string[]
  isLoading: boolean
  isFetching: boolean
  refresh: () => Promise<void>
} {
  const userId = useAuthStore((state) => state.user?.id)
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: [...MODEL_CONFIG_QUERY_KEY, userId],
    queryFn: ({ signal }) => getModelsConfig({ signal }),
    enabled: Boolean(userId),
    staleTime: 30_000,
  })

  return {
    models: data?.models ?? [],
    defaultModel: data?.default ?? "",
    thinkingAvailable: data?.thinkingAvailable ?? false,
    unavailableProviderIds: data?.unavailableProviderIds ?? [],
    unavailableModelIds: data?.unavailableModelIds ?? [],
    isLoading,
    isFetching,
    refresh: async () => {
      await refetch()
    },
  }
}

export function usePreferredModel(): {
  preferredModel: string | null
  setPreferredModel: (modelId: string) => void
} {
  const queryClient = useQueryClient()

  const { data } = useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[PREFERRED_MODEL_KEY] ?? null,
  })

  const mutation = useMutation({
    mutationFn: (modelId: string) => setUserPreference(PREFERRED_MODEL_KEY, modelId),
    onMutate: async (modelId) => {
      await queryClient.cancelQueries({ queryKey: startupPreferencesQueryKey })
      const previous =
        queryClient.getQueryData<StartupPreferences>(startupPreferencesQueryKey)?.[
          PREFERRED_MODEL_KEY
        ] ?? null
      setStartupPreferenceCache(queryClient, PREFERRED_MODEL_KEY, modelId)
      return { previous }
    },
    onError: (_error, _modelId, context) => {
      setStartupPreferenceCache(queryClient, PREFERRED_MODEL_KEY, context?.previous ?? null)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: startupPreferencesQueryKey })
    },
  })

  return {
    preferredModel: data ?? null,
    setPreferredModel: (modelId: string) => mutation.mutate(modelId),
  }
}

/**
 * 富输入用的模型偏好（默认模型与各模型的推理强度），跟启动期偏好共用一份 React Query 缓存
 * （见 api/startup-preferences）。取值与写入逻辑在 agent-react 的输入框里，这里只提供数据。
 */
export function useInputModelPreferences(): InputModelPreferences {
  const queryClient = useQueryClient()
  const { preferredModel, setPreferredModel } = usePreferredModel()
  const { data } = useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[MODEL_REASONING_LEVELS_KEY] ?? null,
  })
  const readLevels = () =>
    queryClient.getQueryData<StartupPreferences>(startupPreferencesQueryKey)?.[MODEL_REASONING_LEVELS_KEY] ?? null
  const mutation = useMutation({
    mutationFn: ({ modelId, level }: { modelId: string; level: string }) => {
      const current = parseModelReasoningLevels(readLevels())
      return setUserPreference(MODEL_REASONING_LEVELS_KEY, JSON.stringify({ ...current, [modelId]: level }))
    },
    onMutate: async ({ modelId, level }) => {
      await queryClient.cancelQueries({ queryKey: startupPreferencesQueryKey })
      const previous = readLevels()
      setStartupPreferenceCache(
        queryClient,
        MODEL_REASONING_LEVELS_KEY,
        JSON.stringify({ ...parseModelReasoningLevels(previous), [modelId]: level }),
      )
      return { previous }
    },
    onError: (_error, _variables, context) => {
      setStartupPreferenceCache(queryClient, MODEL_REASONING_LEVELS_KEY, context?.previous ?? null)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: startupPreferencesQueryKey })
    },
  })
  const reasoningLevels = useMemo(() => parseModelReasoningLevels(data), [data])
  return {
    preferredModel,
    setPreferredModel,
    reasoningLevels,
    setReasoningLevel: (modelId, level) => {
      if (modelId) mutation.mutate({ modelId, level })
    },
  }
}
