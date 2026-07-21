import { apiFetch, getClient } from "./client"

export interface ProdSolution {
  id: string
  name: string
  description?: string | null
  status: string
  current_dag_version: number
  current_architecture_version?: number
  created_by: string
  created_at: string
  updated_at: string
  session_id?: string | null
  ai_assist?: boolean
  flow_session_id?: string | null
  flow_ai_assist?: boolean
  architecture_session_id?: string | null
  architecture_ai_assist?: boolean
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

export interface ArchitectureNode {
  id: string
  name: string
  parent_id?: string | null
  dashed_parent_ids?: string[]
  title?: string
  description?: string
}

export interface ArchitecturePayload {
  nodes: ArchitectureNode[]
  viewport?: Record<string, unknown> | null
}

export interface ArchitectureVersion extends ArchitecturePayload {
  solution_id: string
  version: number
  created_at: string
  created_by: string
  message?: string | null
  change_type: string
  rollback_from_version?: number | null
  is_published: boolean
}

export type ArchitectureVersionListItem = DagVersionListItem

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
  token_prefix?: string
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
  member_user_ids?: string[]
  agent_ids?: string[]
}

export interface WorkspaceIssueCreateRequest {
  title: string
  description?: string
  priority?: "urgent" | "high" | "medium" | "low" | "none"
  status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "blocked" | "cancelled"
  assignee?: string
  assignee_type?: IssueAssigneeType
  assignee_id?: string
  project?: string
}

export interface WorkspaceIssue {
  id?: string
  workspace_id?: string
  number?: number
  identifier?: string
  title?: string
  issue_url?: string
  description?: string | null
  status?: IssueStatus
  priority?: IssuePriority
  assignee?: string
  assignee_type?: IssueAssigneeType | null
  assignee_id?: string | null
  creator_type?: IssueAssigneeType
  creator_id?: string
  parent_issue_id?: string | null
  project_id?: string | null
  start_date?: string | null
  due_date?: string | null
  metadata?: Record<string, unknown>
  labels?: Array<{ id: string; name: string; color?: string | null }>
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

export type IssueStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "done"
  | "blocked"
  | "cancelled"

export type IssuePriority = "urgent" | "high" | "medium" | "low" | "none"
export type IssueAssigneeType = "member" | "agent" | "squad"

export interface WorkspaceIssueListResponse {
  issues: WorkspaceIssue[]
  total: number
}

export interface WorkspaceIssueGroup {
  id: string
  assignee_type: IssueAssigneeType | null
  assignee_id: string | null
  issues: WorkspaceIssue[]
  total: number
}

export interface WorkspaceIssueGroupedResponse {
  groups: WorkspaceIssueGroup[]
}

export interface WorkspaceIssueTimelineEntry {
  type: "activity" | "comment"
  id: string
  actor_type: string
  actor_id: string
  created_at: string
  action?: string
  details?: Record<string, unknown>
  content?: string
  parent_id?: string | null
  updated_at?: string
  comment_type?: string
}

export interface WorkspaceIssueTaskRun {
  id: string
  status?: string
  title?: string
  name?: string
  goal?: string
  created_at?: string
  updated_at?: string
  started_at?: string | null
  completed_at?: string | null
  [key: string]: unknown
}

export interface WorkspaceIssueUsageSummary {
  total_tokens?: number
  total_cost_usd?: number
  input_tokens?: number
  output_tokens?: number
  [key: string]: unknown
}

export interface WorkspaceMember {
  id?: string
  workspace_id?: string
  user_id?: string
  role?: string
  name?: string
  email?: string
  avatar_url?: string | null
  created_at?: string
  [key: string]: unknown
}

export interface WorkspaceAssistantSession {
  user_id?: string
  workspace_id: string
  biz_role_id: string
  session_id?: string | null
  created_at?: string | null
  updated_at?: string | null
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

export async function refreshProdUserToken(user: ProdUser): Promise<ProdUserTokenStatus> {
  return apiFetch<ProdUserTokenStatus>("/api/prod_users/token-refresh", {
    method: "POST",
    body: JSON.stringify({ user }),
  })
}

export async function listUserWorkspaces(): Promise<UserWorkspace[]> {
  const payload = await apiFetch<{ items?: UserWorkspace[] }>("/api/prod_workspaces")
  return Array.isArray(payload.items) ? [...payload.items].reverse() : []
}

export async function createUserWorkspace(
  request: CreateUserWorkspaceRequest,
): Promise<UserWorkspace> {
  return apiFetch<UserWorkspace>("/api/prod_workspaces", {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export async function getUserWorkspace(workspaceId: string): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}`,
  )
}

export async function updateUserWorkspace(
  workspaceId: string,
  request: { name?: string; description?: string },
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(request),
    },
  )
}

export async function listWorkspaceAgents(workspaceId: string): Promise<Array<Record<string, unknown>>> {
  const payload = await apiFetch<{ items?: Array<Record<string, unknown>> }>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/agents`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function connectWorkspaceAgent(
  workspaceId: string,
  request: { agent_id: string },
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/agents`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  )
}

export async function removeWorkspaceAgent(
  workspaceId: string,
  agentId: string,
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`,
    {
      method: "DELETE",
    },
  )
}

export async function listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const payload = await apiFetch<{ items?: WorkspaceMember[] }>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/members`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function addWorkspaceMember(
  workspaceId: string,
  request: { user_id: string; role?: "owner" | "admin" | "member" },
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/members`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  )
}

export async function removeWorkspaceMember(
  workspaceId: string,
  userId: string,
): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    {
      method: "DELETE",
    },
  )
}

export async function getWorkspaceAssistantSession(
  workspaceId: string,
  bizRoleId: string,
): Promise<WorkspaceAssistantSession> {
  const search = new URLSearchParams({ biz_role_id: bizRoleId })
  return apiFetch<WorkspaceAssistantSession>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/assistant-session?${search}`,
  )
}

export async function upsertWorkspaceAssistantSession(
  workspaceId: string,
  request: { biz_role_id: string; session_id: string },
): Promise<WorkspaceAssistantSession> {
  return apiFetch<WorkspaceAssistantSession>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/assistant-session`,
    {
      method: "PUT",
      body: JSON.stringify(request),
    },
  )
}

export async function createWorkspaceIssue(
  workspaceId: string,
  request: WorkspaceIssueCreateRequest,
): Promise<Record<string, unknown>> {
  const response = await getClient().fetch(
    "POST",
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues`,
    {
      expectOk: false,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    },
  )
  if (!response.ok) {
    throw new Error(await readApiErrorMessage(response))
  }
  return response.json() as Promise<Record<string, unknown>>
}

export async function listWorkspaceIssues(workspaceId: string): Promise<WorkspaceIssue[]> {
  const payload = await apiFetch<{ items?: WorkspaceIssue[] }>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

function issueSearch(params: Record<string, string | number | boolean | undefined>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue
    search.set(key, String(value))
  }
  return search.toString()
}

async function readApiErrorMessage(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { detail?: unknown }
    const detail = payload.detail
    if (typeof detail === "string" && detail.trim()) return detail
  } catch {
    // Fall through to status text.
  }
  return `请求失败：${response.status} ${response.statusText}`
}

export async function queryWorkspaceIssues(
  workspaceId: string,
  params: {
    status?: IssueStatus
    priority?: IssuePriority
    limit?: number
    offset?: number
    open_only?: boolean
  } = {},
): Promise<WorkspaceIssueListResponse> {
  const search = issueSearch(params)
  const payload = await apiFetch<WorkspaceIssueListResponse>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/query?${search}`,
  )
  return {
    issues: Array.isArray(payload.issues) ? payload.issues : [],
    total: Number(payload.total ?? 0),
  }
}

export async function queryWorkspaceGroupedIssues(
  workspaceId: string,
  params: {
    group_by: "assignee"
    statuses?: string
    limit?: number
    offset?: number
  },
): Promise<WorkspaceIssueGroupedResponse> {
  const search = issueSearch(params)
  const payload = await apiFetch<WorkspaceIssueGroupedResponse>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/grouped?${search}`,
  )
  return { groups: Array.isArray(payload.groups) ? payload.groups : [] }
}

export async function getWorkspaceIssue(
  workspaceId: string,
  issueId: string,
): Promise<WorkspaceIssue> {
  return apiFetch<WorkspaceIssue>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}`,
  )
}

export async function updateWorkspaceIssue(
  workspaceId: string,
  issueId: string,
  updates: Partial<WorkspaceIssue>,
): Promise<WorkspaceIssue> {
  return apiFetch<WorkspaceIssue>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}`,
    {
      method: "PUT",
      body: JSON.stringify(updates),
    },
  )
}

export async function getWorkspaceIssueTimeline(
  workspaceId: string,
  issueId: string,
): Promise<WorkspaceIssueTimelineEntry[]> {
  const payload = await apiFetch<WorkspaceIssueTimelineEntry[]>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}/timeline`,
  )
  return Array.isArray(payload) ? payload : []
}

export async function getWorkspaceIssueTaskRuns(
  workspaceId: string,
  issueId: string,
): Promise<WorkspaceIssueTaskRun[]> {
  const payload = await apiFetch<WorkspaceIssueTaskRun[]>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}/task-runs`,
  )
  return Array.isArray(payload) ? payload : []
}

export async function getWorkspaceIssueUsage(
  workspaceId: string,
  issueId: string,
): Promise<WorkspaceIssueUsageSummary> {
  return apiFetch<WorkspaceIssueUsageSummary>(
    `/api/prod_workspaces/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}/usage`,
  )
}

export async function createProdSolution(request: {
  name: string
  description?: string | null
  session_id?: string | null
  ai_assist?: boolean
  flow_session_id?: string | null
  flow_ai_assist?: boolean
  architecture_session_id?: string | null
  architecture_ai_assist?: boolean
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

export async function getCurrentArchitecture(solutionId: string): Promise<ArchitectureVersion> {
  return apiFetch<ArchitectureVersion>(`/api/prod_solution/architecture/${encodeURIComponent(solutionId)}`)
}

export async function saveArchitecture(
  solutionId: string,
  request: {
    base_version: number
    architecture: ArchitecturePayload
    message?: string | null
  },
): Promise<ArchitectureVersion> {
  return apiFetch<ArchitectureVersion>(`/api/prod_solution/architecture/${encodeURIComponent(solutionId)}`, {
    method: "PUT",
    body: JSON.stringify(request),
  })
}

export async function validateArchitecture(solutionId: string, architecture: ArchitecturePayload): Promise<{
  ok: boolean
  errors: Array<{ code: string; message: string }>
}> {
  return apiFetch(`/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/validate`, {
    method: "POST",
    body: JSON.stringify({ architecture }),
  })
}

export async function publishArchitecture(
  solutionId: string,
  request: { architecture?: ArchitecturePayload; version?: number; message?: string | null } = {},
): Promise<ArchitectureVersion> {
  return apiFetch<ArchitectureVersion>(
    `/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/publish`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  )
}

export async function listArchitectureVersions(
  solutionId: string,
): Promise<ArchitectureVersionListItem[]> {
  const payload = await apiFetch<{ items?: ArchitectureVersionListItem[] }>(
    `/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/versions`,
  )
  return Array.isArray(payload.items) ? payload.items : []
}

export async function getArchitectureVersion(
  solutionId: string,
  version: number,
): Promise<ArchitectureVersion> {
  return apiFetch<ArchitectureVersion>(
    `/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/versions/${encodeURIComponent(String(version))}`,
  )
}

export async function rollbackArchitecture(
  solutionId: string,
  request: { from_version: number; message?: string | null },
): Promise<ArchitectureVersion> {
  return apiFetch<ArchitectureVersion>(
    `/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/rollback`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  )
}

export async function deleteArchitectureVersion(
  solutionId: string,
  version: number,
): Promise<{ ok: boolean }> {
  return apiFetch(
    `/api/prod_solution/architecture/${encodeURIComponent(solutionId)}/versions/${encodeURIComponent(String(version))}`,
    {
      method: "DELETE",
    },
  )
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

export async function getProdAgent(providerKey: string): Promise<ProdAgentRecord> {
  return apiFetch<ProdAgentRecord>(`/api/prod_agents/${encodeURIComponent(providerKey)}`)
}

export interface ProdAgentWorkspaceReference {
  id: string
  name: string
  slug?: string | null
}

export async function getProdAgentWorkspaceReferences(
  recordId: string,
  options: { refresh?: boolean } = {},
): Promise<{ items: ProdAgentWorkspaceReference[]; count: number; cached?: boolean }> {
  const search = options.refresh ? "?refresh=true" : ""
  return apiFetch<{ items: ProdAgentWorkspaceReference[]; count: number; cached?: boolean }>(
    `/api/prod_agents/${encodeURIComponent(recordId)}/workspace-references${search}`,
  )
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
