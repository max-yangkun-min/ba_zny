import { type QueryClient, useQuery } from "@tanstack/react-query"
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

/**
 * 知识库列表（blade_hub `/api/kb`）的查询定义。输入框的 `@` 联想在菜单真正打开时
 * 才用 `fetchKnowledgeBases()` 按需拉，不在每个输入框挂载时都请求一次 Hub；
 * 列表变化不频繁，一分钟内复用缓存。
 */
export const knowledgeBasesQueryOptions = {
  queryKey: ["registry", "knowledge-bases"] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) => knowledgeApi.list({ signal }),
  staleTime: 60_000,
}

export function fetchKnowledgeBases(queryClient: QueryClient): Promise<KnowledgeBase[]> {
  return queryClient.fetchQuery(knowledgeBasesQueryOptions)
}

export function useKnowledgeBases(options: { enabled?: boolean } = {}) {
  const {
    data = EMPTY_KNOWLEDGE_BASES,
    isLoading: loading,
    error,
    refetch,
  } = useQuery({ ...knowledgeBasesQueryOptions, enabled: options.enabled ?? true })

  return { data, loading, error, refetch }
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
