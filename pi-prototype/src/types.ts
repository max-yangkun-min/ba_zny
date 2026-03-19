export type JsonPrimitive = boolean | number | string | null

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]

export interface JsonObject {
  [key: string]: JsonValue
}

export interface SkillMetadata {
  id: string
  name: string
  description: string
  dirName: string
  hasMcpTools: boolean
  local?: boolean
  path?: string
  references?: string[]
}

export interface SkillContent extends SkillMetadata {
  content: string
}

export interface SkillSearchResult {
  results: SkillMetadata[]
  total?: number
}

export interface DownloadResult {
  downloaded: string[]
  skipped: string[]
  failed: string[]
}

export interface McpToolInfo {
  name: string
  description: string
  inputSchema: JsonObject
}

export interface SkillClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
}

export interface McpClientPoolOptions {
  registryUrl?: string
  clientName?: string
  clientVersion?: string
}

export type AgentStatus = "idle" | "running" | "completed" | "failed" | "aborted"

export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "unknown"

export interface AgentInfo {
  id: string
  parentId: string | null
  skillId: string | null
  task: string
  workDir: string
  status: AgentStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  error?: string
  heliconeSessionId: string
  loadedSkillIds: string[]
  loadedToolNames: string[]
}

export interface CreateRootAgentOptions {
  task: string
  userId?: string
  abortSignal?: AbortSignal
}

export interface CreateChildAgentOptions {
  parentId: string
  skillId: string
  task: string
  outputDir?: string
  blocking?: boolean
  timeoutMinutes?: number
  abortSignal?: AbortSignal
}

export interface BackgroundTaskInfo {
  id: string
  command: string
  args: string[]
  cwd: string
  stdoutPath: string
  stderrPath: string
  status: BackgroundTaskStatus
  createdAt: string
  startedAt: string
  finishedAt?: string
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  pid?: number
}

export interface BackgroundTaskStartOptions {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
}

export interface BackgroundTaskCheckOptions {
  id: string
  tailLines?: number
}

export interface BackgroundTaskCheckResult {
  task: BackgroundTaskInfo
  stdoutTail: string
  stderrTail: string
}

export interface AgentStats {
  id: string
  status: AgentStatus
  /** 结构与 pi-coding-agent SessionStats["tokens"] 一致 */
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  cost: number
}

export interface AggregatedStats {
  agents: AgentStats[]
  totals: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
    cost: number
  }
}

export interface CustomToolDeps {
  agentManager: {
    createChildAgent(options: CreateChildAgentOptions): Promise<AgentInfo>
    registerLoadedSkillTools(
      agentId: string,
      skillId: string,
      tools: unknown[],
    ): Promise<string[]>
    resolveAgentIdByWorkDir(workDir: string): string | undefined
    startBackground(options: BackgroundTaskStartOptions): Promise<BackgroundTaskInfo>
    checkBackground(options: BackgroundTaskCheckOptions): Promise<BackgroundTaskCheckResult>
  }
  skillClient: {
    search(query: string, limit?: number): Promise<SkillMetadata[]>
    getContent(skillId: string): Promise<SkillContent>
  }
  downloadSkill(skillId: string): Promise<DownloadResult>
  mcpClientPool: {
    listTools(skillDirName: string): Promise<McpToolInfo[]>
    callTool(
      skillDirName: string,
      toolName: string,
      args?: Record<string, unknown>,
    ): Promise<{ text: string; isError: boolean }>
  }
}
