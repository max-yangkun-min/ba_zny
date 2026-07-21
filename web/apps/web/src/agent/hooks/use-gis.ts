import { useQuery } from "@tanstack/react-query"
import { fetchGisState, fetchRuntimeConfig } from "../api/gis-api"
import type { GisGoal, GisResource, GisTarget, RuntimeConfig } from "../schemas/gis"
import { useGisStore } from "../stores/gis-store"

const EMPTY_GOALS: GisGoal[] = []
const EMPTY_RESOURCES: GisResource[] = []
const EMPTY_TARGETS: GisTarget[] = []
const EMPTY_RUNTIME_CONFIG: RuntimeConfig = {
  sentryDsn: "",
  gisMapUrl: "",
  bladeOsPath: "",
}

export function useGisState(sessionId: string | null | undefined) {
  const setGoals = useGisStore((state) => state.setGoals)
  const setResources = useGisStore((state) => state.setResources)
  const setTargets = useGisStore((state) => state.setTargets)
  const goals = useGisStore((state) =>
    sessionId ? (state.goalsBySession[sessionId] ?? EMPTY_GOALS) : EMPTY_GOALS,
  )
  const resources = useGisStore((state) =>
    sessionId ? (state.resourcesBySession[sessionId] ?? EMPTY_RESOURCES) : EMPTY_RESOURCES,
  )
  const targets = useGisStore((state) =>
    sessionId ? (state.targetsBySession[sessionId] ?? EMPTY_TARGETS) : EMPTY_TARGETS,
  )

  const query = useQuery({
    queryKey: ["gis-state", sessionId],
    queryFn: ({ signal }) =>
      fetchGisState(sessionId!, { signal }).then((state) => {
        setGoals(sessionId!, state.goals)
        setResources(sessionId!, state.resources)
        setTargets(sessionId!, state.targets)
        return state
      }),
    enabled: Boolean(sessionId),
  })

  return {
    data: {
      goals,
      resources,
      targets,
    },
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}

export function useRuntimeConfig() {
  const query = useQuery({
    queryKey: ["runtime-config"],
    queryFn: ({ signal }) => fetchRuntimeConfig({ signal }),
  })

  return {
    data: query.data ?? EMPTY_RUNTIME_CONFIG,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
