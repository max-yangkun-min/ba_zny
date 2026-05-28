import { apiFetch } from "./client"

export interface ProdSolution {
  id: string
  name: string
  description?: string | null
  status: string
  current_dag_version: number
  created_by: string
  created_at: string
  updated_at: string
  session_id?: string | null
  ai_assist?: boolean
}

export interface DslStep {
  id: string
  type: string
  name: string
  next?: string[]
  branches?: string[]
  condition?: string
  true?: string[]
  false?: string[]
  body?: string[]
}

export interface DagPayload {
  steps: DslStep[]
  viewport?: Record<string, unknown> | null
}

export interface DagVersion {
  solution_id: string
  version: number
  steps: DslStep[]
  viewport?: Record<string, unknown> | null
  created_at: string
  created_by: string
  message?: string | null
  change_type: string
  rollback_from_version?: number | null
  is_published: boolean
}

export interface DagVersionListItem {
  version: number
  created_at: string
  created_by: string
  message?: string | null
  change_type: string
  rollback_from_version?: number | null
  is_published: boolean
}

export interface MulticaRuntime {
  id: string
  name?: string
  [key: string]: unknown
}

export interface MulticaAgent {
  id: string
  name?: string
  runtime_id?: string
  visibility?: string
  instructions?: string
  [key: string]: unknown
}

export interface ProdAgentPreviewUrl {
  name: string
  url: string
}

export interface ProdAgentCatalogRole {
  id: string
  name: string
  description?: string
}

export interface ProdAgentCatalogSolution {
  id: string
  name: string
  layout_type: string
  initial_mode?: string | null
  roles: ProdAgentCatalogRole[]
}

export interface ProdAgentRecord {
  id: string
  user_id: string
  name: string
  icon: string
  agent_id: string
  solution_id: string
  biz_role_id: string
  agent_template: string
  initial_mode?: string | null
  skills: string[]
  skills_data: Record<string, unknown>
  skills_data_raw: Record<string, string>
  init_script: string
  layout_type: string
  preview_urls: ProdAgentPreviewUrl[]
  runtime_provider: string
  visibility: string
  instructions: string
  instantiated: boolean
  instantiated_agent_id?: string | null
  instantiated_at?: string | null
  instantiate_error?: string | null
  instantiated_agent?: Record<string, unknown>
  create_warning?: string
  created_at: string
  updated_at: string
}

export interface ProdSolutionAgentBinding {
  solution_id: string
  prod_agent_id: string
  created_at: string
  updated_at: string
}

export interface ProdUser {
  sub: string
  email?: string
  name?: string
  preferred_username?: string
  picture?: string | null
}

export interface ProdUserTokenStatus {
  sub: string
  email: string
  ok: boolean
  changed: boolean
  message: string
}

export interface UserWorkspace {
  id: string
  name?: string
  slug?: string
  role?: string
  [key: string]: unknown
}

export interface CreateUserWorkspaceRequest {
  name: string
  description?: string
}

export interface WorkspaceIssueCreateRequest {
  title: string
  description?: string
  priority?: "urgent" | "high" | "medium" | "low" | "none"
  status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "blocked" | "cancelled"
  assignee?: string
  assignee_id?: string
  project?: string
}

export interface WorkspaceIssue {
  id?: string
  title?: string
  issue_url?: string
  description?: string
  status?: string
  priority?: string
  assignee?: string
  assignee_id?: string
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

export async function listProdSolutions(): Promise<ProdSolution[]> {
  const payload = await apiFetch<{ items?: ProdSolution[] }>("/api/prod_solution")
  return Array.isArray(payload.items) ? payload.items : []
}

export async function listProdUsers(): Promise<ProdUser[]> {
  const payload = await apiFetch<{ items?: ProdUser[] }>("/api/prod_users")
  return Array.isArray(payload.items) ? payload.items : []
}

export async function checkProdUserTokenStatus(users: ProdUser[]): Promise<ProdUserTokenStatus[]> {
  const payload = await apiFetch<{ items?: ProdUserTokenStatus[] }>("/api/prod_users/token-status", {
    method: "POST",
    body: JSON.stringify({ users }),
  })
  return Array.isArray(payload.items) ? payload.items : []
}

export async function listUserWorkspaces(email: string): Promise<UserWorkspace[]> {
  const payload = await apiFetch<{ items?: UserWorkspace[] }>(
    `/api/prod_workspaces?email=${encodeURIComponent(email)}`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function createUserWorkspace(
  email: string,
  request: CreateUserWorkspaceRequest,
): Promise<UserWorkspace> {
  return apiFetch<UserWorkspace>(`/api/prod_workspaces?email=${encodeURIComponent(email)}`, {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function getUserWorkspace(email: string, workspaceId: string): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}?email=${encodeURIComponent(email)}`,
  )
}

export async function listWorkspaceAgents(email: string, workspaceId: string): Promise<Array<Record<string, unknown>>> {
  const payload = await apiFetch<{ items?: Array<Record<string, unknown>> }>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/agents?email=${encodeURIComponent(email)}`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function createWorkspaceIssue(
  email: string,
  workspaceId: string,
  request: WorkspaceIssueCreateRequest,
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues?email=${encodeURIComponent(email)}`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  )
}

export async function listWorkspaceIssues(email: string, workspaceId: string): Promise<WorkspaceIssue[]> {
  const payload = await apiFetch<{ items?: WorkspaceIssue[] }>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues?email=${encodeURIComponent(email)}`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function createProdSolution(request: {
  name: string
  description?: string | null
  session_id?: string | null
  ai_assist?: boolean
}): Promise<ProdSolution> {
  return apiFetch<ProdSolution>("/api/prod_solution", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function updateProdSolution(
  solutionId: string,
  request: {
    name?: string
    description?: string | null
    status?: string
  },
): Promise<ProdSolution> {
  return apiFetch<ProdSolution>(`/api/prod_solution/${encodeURIComponent(solutionId)}`, {
    method: "PATCH",
    body: JSON.stringify(request),
  })
}

export async function deleteProdSolution(solutionId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/prod_solution/${encodeURIComponent(solutionId)}`, {
    method: "DELETE",
  })
}

export async function updateSessionId(solutionId: string, sessionId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/prod_solution/${encodeURIComponent(solutionId)}/session`, {
    method: "PUT",
    body: JSON.stringify({ session_id: sessionId }),
  })
}

export async function getProdSolutionAgentBinding(
  solutionId: string,
): Promise<ProdSolutionAgentBinding[]> {
  const payload = await apiFetch<{ items?: ProdSolutionAgentBinding[] }>(
    `/api/prod_solution/${encodeURIComponent(solutionId)}/agent-binding`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function setProdSolutionAgentBinding(
  solutionId: string,
  prodAgentId: string,
): Promise<ProdSolutionAgentBinding> {
  const payload = await apiFetch<{ item: ProdSolutionAgentBinding }>(
    `/api/prod_solution/${encodeURIComponent(solutionId)}/agent-binding`,
    {
      method: "PUT",
      body: JSON.stringify({ prod_agent_id: prodAgentId }),
    },
  )
  return payload.item
}

export async function removeProdSolutionAgentBinding(
  solutionId: string,
  prodAgentId: string,
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/prod_solution/${encodeURIComponent(solutionId)}/agent-binding?prod_agent_id=${encodeURIComponent(prodAgentId)}`,
    {
    method: "DELETE",
    },
  )
}

export async function getCurrentDag(solutionId: string): Promise<DagVersion> {
  return apiFetch<DagVersion>(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}`)
}

export async function saveDag(
  solutionId: string,
  request: {
    base_version: number
    dag: DagPayload
    message?: string | null
  },
): Promise<DagVersion> {
  return apiFetch<DagVersion>(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}`, {
    method: "PUT",
    body: JSON.stringify(request),
  })
}

export async function validateDag(solutionId: string, dag: DagPayload): Promise<{
  ok: boolean
  errors: Array<{ code: string; message: string }>
}> {
  return apiFetch(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}/validate`, {
    method: "POST",
    body: JSON.stringify({ dag }),
  })
}

export async function publishDag(
  solutionId: string,
  request: { dag?: DagPayload; version?: number; message?: string | null } = {},
): Promise<DagVersion> {
  return apiFetch<DagVersion>(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}/publish`, {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function listDagVersions(solutionId: string): Promise<DagVersionListItem[]> {
  const payload = await apiFetch<{ items?: DagVersionListItem[] }>(
    `/api/prod_solution/dag/${encodeURIComponent(solutionId)}/versions`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function getDagVersion(solutionId: string, version: number): Promise<DagVersion> {
  return apiFetch<DagVersion>(
    `/api/prod_solution/dag/${encodeURIComponent(solutionId)}/versions/${encodeURIComponent(String(version))}`,
  )
}

export async function rollbackDag(
  solutionId: string,
  request: { from_version: number; message?: string | null },
): Promise<DagVersion> {
  return apiFetch<DagVersion>(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}/rollback`, {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function deleteVersion(solutionId: string, version: number): Promise<{ ok: boolean }> {
  return apiFetch(`/api/prod_solution/dag/${encodeURIComponent(solutionId)}/versions/${encodeURIComponent(String(version))}`, {
    method: "DELETE",
  })
}

export async function listAgentRuntimes(): Promise<MulticaRuntime[]> {
  const payload = await apiFetch<{ items?: MulticaRuntime[] }>("/api/prod_solution/agents/runtimes")
  return Array.isArray(payload.items) ? payload.items : []
}

export async function listAgents(includeArchived = false): Promise<MulticaAgent[]> {
  const suffix = includeArchived ? "?include_archived=true" : ""
  const payload = await apiFetch<{ items?: MulticaAgent[] }>(`/api/prod_solution/agents${suffix}`)
  return Array.isArray(payload.items) ? payload.items : []
}

export async function getAgent(agentId: string): Promise<MulticaAgent> {
  return apiFetch<MulticaAgent>(`/api/prod_solution/agents/${encodeURIComponent(agentId)}`)
}

export async function createAgent(request: {
  name: string
  runtime_id: string
  instructions?: string
  visibility?: string
}): Promise<MulticaAgent> {
  return apiFetch<MulticaAgent>("/api/prod_solution/agents", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function listProdAgents(): Promise<ProdAgentRecord[]> {
  const payload = await apiFetch<{ items?: ProdAgentRecord[] }>("/api/prod_agents")
  return Array.isArray(payload.items) ? payload.items : []
}

export async function getProdAgent(providerKey: string): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(`/api/prod_agents/${encodeURIComponent(providerKey)}`)
}

export async function listProdAgentCatalogSolutions(): Promise<ProdAgentCatalogSolution[]> {
  const payload = await apiFetch<{ items?: ProdAgentCatalogSolution[] }>("/api/prod_agents/catalog/solutions")
  return Array.isArray(payload.items) ? payload.items : []
}

export async function createProdAgent(request: {
  name: string
  icon?: string
  agent_id?: string | null
  solution_id: string
  biz_role_id: string
  agent_template: string
  initial_mode?: string | null
  skills: string[]
  skills_data: Record<string, string>
  init_script: string
  layout_type: string
  preview_urls: ProdAgentPreviewUrl[]
  runtime_provider: string
  visibility: string
  instructions: string
}): Promise<ProdAgentRecord> {
  return apiFetch<ProdAgentRecord>("/api/prod_agents", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function instantiateProdAgent(recordId: string): Promise<ProdAgentRecord & { ok?: boolean; message?: string }> {
  return apiFetch<ProdAgentRecord & { ok?: boolean; message?: string }>(
    `/api/prod_agents/${encodeURIComponent(recordId)}/instantiate`,
    {
      method: "POST",
    },
  )
}

export async function deleteProdAgent(recordId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/prod_agents/${encodeURIComponent(recordId)}`, {
    method: "DELETE",
  })
}

export async function startProdAgentSession(
  recordId: string,
): Promise<{ session_id: string; route_solution_id: string }> {
  return apiFetch<{ session_id: string; route_solution_id: string }>(
    `/api/prod_agents/${encodeURIComponent(recordId)}/start-session`,
    {
      method: "POST",
    },
  )
}

export async function updateProdAgent(
  recordId: string,
  request: {
    name: string
    icon?: string
    solution_id: string
    biz_role_id: string
    agent_template: string
    initial_mode?: string | null
    skills: string[]
    skills_data: Record<string, string>
    init_script: string
    layout_type: string
    preview_urls: ProdAgentPreviewUrl[]
    runtime_provider: string
  },
): Promise<ProdAgentRecord> {
  return apiFetch<ProdAgentRecord>(`/api/prod_agents/${encodeURIComponent(recordId)}`, {
    method: "PATCH",
    body: JSON.stringify(request),
  })
}
