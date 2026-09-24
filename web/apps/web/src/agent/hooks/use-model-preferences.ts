import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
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
const MODEL_CONFIG_QUERY_KEY = ["model-config"] as const

function parseModelReasoningLevels(value: string | null | undefined): Record<string, string> {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          Boolean(entry[0]) && typeof entry[1] === "string" && Boolean(entry[1]),
      ),
    )
  } catch {
    return {}
  }
}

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
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: MODEL_CONFIG_QUERY_KEY,
    queryFn: () => getModelsConfig(),
    staleTime: 0,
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

export function useReasoningLevelPreference(modelId: string): {
  reasoningLevelPreference: string | null
  setReasoningLevelPreference: (level: string) => void
} {
  const queryClient = useQueryClient()
  const { data } = useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[MODEL_REASONING_LEVELS_KEY] ?? null,
  })
  const readLevels = () =>
    queryClient.getQueryData<StartupPreferences>(startupPreferencesQueryKey)?.[
      MODEL_REASONING_LEVELS_KEY
    ] ?? null
  const mutation = useMutation({
    mutationFn: ({ modelId: nextModelId, level }: { modelId: string; level: string }) => {
      const current = parseModelReasoningLevels(readLevels())
      return setUserPreference(
        MODEL_REASONING_LEVELS_KEY,
        JSON.stringify({ ...current, [nextModelId]: level }),
      )
    },
    onMutate: async ({ modelId: nextModelId, level }) => {
      await queryClient.cancelQueries({ queryKey: startupPreferencesQueryKey })
      const previous = readLevels()
      setStartupPreferenceCache(
        queryClient,
        MODEL_REASONING_LEVELS_KEY,
        JSON.stringify({ ...parseModelReasoningLevels(previous), [nextModelId]: level }),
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
  const preferences = parseModelReasoningLevels(data)
  return {
    reasoningLevelPreference: modelId ? preferences[modelId] ?? null : null,
    setReasoningLevelPreference: (level) => {
      if (modelId) mutation.mutate({ modelId, level })
    },
  }
}
