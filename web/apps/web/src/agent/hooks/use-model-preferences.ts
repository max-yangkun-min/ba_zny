import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { getModelsConfig, type ModelOption } from "../api/models"
import { getUserPreference, setUserPreference } from "../api/user-preferences"

const PREFERRED_MODEL_KEY = "preferred_model"
const THINKING_ENABLED_KEY = "llm.enable_thinking"
const MODEL_CONFIG_QUERY_KEY = ["model-config"] as const
const PREFERRED_MODEL_QUERY_KEY = ["user-preference", PREFERRED_MODEL_KEY] as const
const THINKING_ENABLED_QUERY_KEY = ["user-preference", THINKING_ENABLED_KEY] as const

export function useModelConfig(): {
  models: ModelOption[]
  defaultModel: string
  thinkingAvailable: boolean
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

export function useThinkingPreference(): {
  thinkingEnabled: boolean
  thinkingPreference: boolean | null
  preferenceLoaded: boolean
  setThinkingEnabled: (enabled: boolean) => void
  isLoading: boolean
} {
  const queryClient = useQueryClient()

  const { data, isLoading } = useQuery({
    queryKey: THINKING_ENABLED_QUERY_KEY,
    queryFn: () => getUserPreference(THINKING_ENABLED_KEY),
    staleTime: Number.POSITIVE_INFINITY,
  })

  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      setUserPreference(THINKING_ENABLED_KEY, enabled ? "true" : "false"),
    onMutate: async (enabled) => {
      await queryClient.cancelQueries({ queryKey: THINKING_ENABLED_QUERY_KEY })
      const previous = queryClient.getQueryData<string | null>(THINKING_ENABLED_QUERY_KEY)
      queryClient.setQueryData(THINKING_ENABLED_QUERY_KEY, enabled ? "true" : "false")
      return { previous }
    },
    onError: (_error, _enabled, context) => {
      queryClient.setQueryData(THINKING_ENABLED_QUERY_KEY, context?.previous ?? null)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: THINKING_ENABLED_QUERY_KEY })
    },
  })

  return {
    thinkingEnabled: data !== "false",
    thinkingPreference: data === "true" ? true : data === "false" ? false : null,
    preferenceLoaded: data !== undefined,
    setThinkingEnabled: (enabled) => mutation.mutate(enabled),
    isLoading,
  }
}
