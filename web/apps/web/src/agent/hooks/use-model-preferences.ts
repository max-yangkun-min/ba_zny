import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { getModelsConfig, type ModelOption } from "../api/models"
import { getUserPreference, setUserPreference } from "../api/user-preferences"

const PREFERRED_MODEL_KEY = "preferred_model"
const MODEL_REASONING_LEVELS_KEY = "llm.model_thinking_preferences"
const MODEL_CONFIG_QUERY_KEY = ["model-config"] as const
const PREFERRED_MODEL_QUERY_KEY = ["user-preference", PREFERRED_MODEL_KEY] as const
const MODEL_REASONING_LEVELS_QUERY_KEY = [
  "user-preference",
  MODEL_REASONING_LEVELS_KEY,
] as const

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
    queryKey: PREFERRED_MODEL_QUERY_KEY,
    queryFn: () => getUserPreference(PREFERRED_MODEL_KEY),
    staleTime: Number.POSITIVE_INFINITY,
  })

  const mutation = useMutation({
    mutationFn: (modelId: string) => setUserPreference(PREFERRED_MODEL_KEY, modelId),
    onMutate: async (modelId) => {
      await queryClient.cancelQueries({ queryKey: PREFERRED_MODEL_QUERY_KEY })
      const previous = queryClient.getQueryData<string | null>(PREFERRED_MODEL_QUERY_KEY)
      queryClient.setQueryData(PREFERRED_MODEL_QUERY_KEY, modelId)
      return { previous }
    },
    onError: (_error, _modelId, context) => {
      queryClient.setQueryData(PREFERRED_MODEL_QUERY_KEY, context?.previous ?? null)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PREFERRED_MODEL_QUERY_KEY })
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
    queryKey: MODEL_REASONING_LEVELS_QUERY_KEY,
    queryFn: () => getUserPreference(MODEL_REASONING_LEVELS_KEY),
    staleTime: Number.POSITIVE_INFINITY,
  })
  const mutation = useMutation({
    mutationFn: ({ modelId: nextModelId, level }: { modelId: string; level: string }) => {
      const current = parseModelReasoningLevels(
        queryClient.getQueryData<string | null>(MODEL_REASONING_LEVELS_QUERY_KEY),
      )
      return setUserPreference(
        MODEL_REASONING_LEVELS_KEY,
        JSON.stringify({ ...current, [nextModelId]: level }),
      )
    },
    onMutate: async ({ modelId: nextModelId, level }) => {
      await queryClient.cancelQueries({ queryKey: MODEL_REASONING_LEVELS_QUERY_KEY })
      const previous = queryClient.getQueryData<string | null>(
        MODEL_REASONING_LEVELS_QUERY_KEY,
      )
      queryClient.setQueryData(
        MODEL_REASONING_LEVELS_QUERY_KEY,
        JSON.stringify({ ...parseModelReasoningLevels(previous), [nextModelId]: level }),
      )
      return { previous }
    },
    onError: (_error, _variables, context) => {
      queryClient.setQueryData(MODEL_REASONING_LEVELS_QUERY_KEY, context?.previous ?? null)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: MODEL_REASONING_LEVELS_QUERY_KEY })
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
