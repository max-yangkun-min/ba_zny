import { useMemo } from "react"
import { useModelConfig, usePreferredModel } from "./use-model-preferences"

export function useResolvedModel(activeSessionModel?: string | null): {
  resolvedModel: string
  hasAvailableModel: boolean
  isLoading: boolean
} {
  const { models, defaultModel, isLoading } = useModelConfig()
  const { preferredModel } = usePreferredModel()

  return useMemo(() => {
    if (isLoading) {
      const optimistic =
        activeSessionModel || preferredModel || defaultModel || ""
      return {
        resolvedModel: optimistic,
        hasAvailableModel: !!optimistic,
        isLoading,
      }
    }

    const ids = models.map((model) => model.id)
    const inList = (id: string | null | undefined): id is string =>
      !!id && ids.includes(id)

    if (inList(activeSessionModel)) {
      return { resolvedModel: activeSessionModel, hasAvailableModel: true, isLoading }
    }
    if (inList(preferredModel)) {
      return { resolvedModel: preferredModel, hasAvailableModel: true, isLoading }
    }
    if (inList(defaultModel)) {
      return { resolvedModel: defaultModel, hasAvailableModel: true, isLoading }
    }
    if (ids.length > 0) {
      return { resolvedModel: ids[0], hasAvailableModel: true, isLoading }
    }

    return { resolvedModel: "", hasAvailableModel: false, isLoading }
  }, [activeSessionModel, preferredModel, defaultModel, models, isLoading])
}
