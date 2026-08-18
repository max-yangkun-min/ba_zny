import { useQuery } from "@tanstack/react-query"
import { agentApi, databaseApi, knowledgeApi, toolApi } from "../api/registry"
import type { AgentResource } from "../schemas/studio/agent"
import type { DatabaseResource } from "../schemas/studio/database"
import type { KnowledgeBase } from "../schemas/knowledge-base"
import type { ToolResource } from "../schemas/studio/tool"

const EMPTY_TOOL_PROVIDERS: ToolResource[] = []
const EMPTY_DATA_SOURCES: DatabaseResource[] = []
const EMPTY_KNOWLEDGE_BASES: KnowledgeBase[] = []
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
    // 首页和每个会话的输入框都会挂这个 hook 给 @ 联想用；列表变化不频繁，一分钟内复用。
    staleTime: 60_000,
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
