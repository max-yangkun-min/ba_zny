import { useQuery } from "@tanstack/react-query"
import { agentApi, databaseApi, knowledgeApi, toolApi } from "../api/registry"
import type { AgentResource } from "../schemas/studio/agent"
import type { DatabaseResource } from "../schemas/studio/database"
import type { KnowledgeResource } from "../schemas/studio/knowledge"
import type { ToolResource } from "../schemas/studio/tool"

const EMPTY_TOOL_PROVIDERS: ToolResource[] = []
const EMPTY_DATA_SOURCES: DatabaseResource[] = []
const EMPTY_KNOWLEDGE_BASES: KnowledgeResource[] = []
const EMPTY_AGENTS: AgentResource[] = []

export function useToolProviders() {
  const {
    data = EMPTY_TOOL_PROVIDERS,
    isLoading: loading,
    error,
  } = useQuery({
    queryKey: ["registry", "tool-providers"],
    queryFn: ({ signal }) => toolApi.list({ signal }),
  })

  return { data, loading, error }
}

export function useDataSources() {
  const {
    data = EMPTY_DATA_SOURCES,
    isLoading: loading,
    error,
  } = useQuery({
    queryKey: ["registry", "data-sources"],
    queryFn: ({ signal }) => databaseApi.list({ signal }),
  })

  return { data, loading, error }
}

export function useKnowledgeBases() {
  const {
    data = EMPTY_KNOWLEDGE_BASES,
    isLoading: loading,
    error,
  } = useQuery({
    queryKey: ["registry", "knowledge-bases"],
    queryFn: ({ signal }) => knowledgeApi.list({ signal }),
  })

  return { data, loading, error }
}

export function useAgents() {
  const {
    data = EMPTY_AGENTS,
    isLoading: loading,
    error,
  } = useQuery({
    queryKey: ["registry", "agents"],
    queryFn: ({ signal }) => agentApi.list({ signal }),
  })

  return { data, loading, error }
}
