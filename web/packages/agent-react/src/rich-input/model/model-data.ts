/**
 * 模型目录与用户的模型偏好（默认模型、各模型的推理强度）。默认实现直接用 BladeClient 请求；
 * 内置 Web 用自己的 React Query 缓存覆盖（与设置页、启动期偏好共用一份），见 `RichInputServices`。
 */
import { useEffect } from "react"
import type { BladeClient } from "@blade-hq/agent-client"
import { useBladeClient } from "../../context"
import {
  type InputModelCatalog,
  type InputModelOption,
  type InputModelPreferences,
  parseModelReasoningLevels,
} from "../../chat/runtime/input-services"
import { fetchClientQuery, setClientQueryData, useClientQuery } from "../lib/client-query"

export type {
  InputModelCatalog as ModelCatalogState,
  InputModelOption as ModelOption,
  InputModelPreferences as ModelPreferencesState,
} from "../../chat/runtime/input-services"

interface ModelCatalogResponse {
  default: string
  thinkingAvailable?: boolean
  unavailableProviderIds?: string[]
  unavailableModelIds?: string[]
  models: InputModelOption[]
}

const EMPTY_MODELS: InputModelOption[] = []
const EMPTY_IDS: string[] = []
const CATALOG_KEY = "model-catalog"

export function useClientModelCatalog(): InputModelCatalog {
  const { data, isLoading, isFetching, refetch } = useClientQuery<ModelCatalogResponse>(
    CATALOG_KEY,
    (client) => client.json("GET", "/api/config/models"),
    { staleMs: 0 },
  )
  useEffect(() => {
    const timer = setInterval(() => { void refetch() }, 30_000)
    return () => clearInterval(timer)
  }, [refetch])
  return {
    models: data?.models ?? EMPTY_MODELS,
    defaultModel: data?.default ?? "",
    thinkingAvailable: data?.thinkingAvailable ?? false,
    unavailableProviderIds: data?.unavailableProviderIds ?? EMPTY_IDS,
    unavailableModelIds: data?.unavailableModelIds ?? EMPTY_IDS,
    isLoading,
    isFetching,
    refresh: async () => {
      await refetch()
    },
  }
}

export const PREFERRED_MODEL_KEY = "preferred_model"
export const MODEL_REASONING_LEVELS_KEY = "llm.model_thinking_preferences"
const PREFERENCES_KEY = "model-preferences"

type PreferenceValues = Record<string, string | null>

function loadPreferences(client: BladeClient): Promise<PreferenceValues> {
  const query = new URLSearchParams()
  query.append("key", PREFERRED_MODEL_KEY)
  query.append("key", MODEL_REASONING_LEVELS_KEY)
  return client
    .json<{ values: PreferenceValues }>("GET", `/api/user/preferences?${query.toString()}`)
    .then((response) => response.values ?? {})
}

async function writePreference(client: BladeClient, key: string, value: string) {
  const previous = await fetchClientQuery(client, PREFERENCES_KEY, loadPreferences, { staleMs: 60_000 }).catch(
    () => ({}) as PreferenceValues,
  )
  setClientQueryData<PreferenceValues>(client, PREFERENCES_KEY, (current) => ({ ...current, [key]: value }))
  try {
    await client.json("PUT", `/api/user/preferences/${encodeURIComponent(key)}`, { value })
  } catch {
    setClientQueryData<PreferenceValues>(client, PREFERENCES_KEY, (current) => ({ ...current, [key]: previous[key] ?? null }))
  }
}

const EMPTY_LEVELS: Record<string, string> = {}

export function useClientModelPreferences(): InputModelPreferences {
  const client = useBladeClient()
  const { data } = useClientQuery<PreferenceValues>(PREFERENCES_KEY, loadPreferences, { staleMs: 60_000 })
  const rawLevels = data?.[MODEL_REASONING_LEVELS_KEY] ?? null
  const reasoningLevels = rawLevels ? parseModelReasoningLevels(rawLevels) : EMPTY_LEVELS
  return {
    preferredModel: data?.[PREFERRED_MODEL_KEY] ?? null,
    setPreferredModel: (modelId) => void writePreference(client, PREFERRED_MODEL_KEY, modelId),
    reasoningLevels,
    setReasoningLevel: (modelId, level) => {
      if (!modelId) return
      void writePreference(
        client,
        MODEL_REASONING_LEVELS_KEY,
        JSON.stringify({ ...reasoningLevels, [modelId]: level }),
      )
    },
  }
}
