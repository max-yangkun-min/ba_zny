/**
 * React Query 的 queryKey 工厂：同一个接口只有一个 key。
 *
 * 同一份数据落在两个 key 下，失效只会命中其中一个——另一处界面静默显示旧数据，不报错。
 * 所以 key 一律从这里取，不在调用点手写数组：
 *
 * - 按领域分层，根名统一（`sessions`、`agent-board`……），整个领域可以按根失效；
 * - ID 一律转成字符串：路由参数是字符串、接口返回是数字，混用就会裂成两个 key。
 *
 * 新领域、新接口在各自领域迁移时补进来；没迁移的调用点暂时仍手写，但必须与这里的形状一致。
 */

type Id = string | number | null | undefined

const id = (value: Id) => (value == null ? value : String(value))
const bladehubCatalog = (userId: Id) => ["bladehub-store-skills", id(userId)] as const

export const queryKeys = {
  knowledge: {
    /** 我的库列表；聊天输入框的 @ 联想（agent/hooks/use-registry.ts）共用这个 key。 */
    list: ["registry", "knowledge-bases"] as const,
    market: ["registry", "kb-market"] as const,
    detail: (kbId: Id) => ["registry", "kb-detail", id(kbId)] as const,
    docs: (kbId: Id) => ["registry", "kb-docs", id(kbId)] as const,
    netdisk: (path: string) => ["registry", "kb-netdisk", path] as const,
    platforms: ["kb", "platforms"] as const,
  },

  sessions: {
    all: ["sessions"] as const,
    detail: (sessionId: Id) => ["sessions", id(sessionId), "detail"] as const,
    skillInfo: (sessionId: Id) => ["sessions", id(sessionId), "skill-info"] as const,
    homeSidebar: () => ["sessions", "home-sidebar"] as const,
    mobileDrawer: () => ["sessions", "mobile-drawer"] as const,
    solutionInfo: (sessionId: Id) => ["sessions", id(sessionId), "solution-info"] as const,
  },
  chatGroups: {
    list: () => ["chat-groups"] as const,
    detail: (groupId: Id) => ["chat-groups", id(groupId)] as const,
    sessionsAll: () => ["chat-groups", "sessions"] as const,
    sessions: (groupId: Id) => ["chat-groups", "sessions", id(groupId)] as const,
    sidebarSessions: (groupId: Id) => ["chat-groups", "sessions", id(groupId), "sidebar"] as const,
  },
  sessionFiles: {
    text: (sessionId: Id, path: string) => ["session-file", id(sessionId), path] as const,
  },
  skills: {
    developing: ["skill-editor", "developing-skills"] as const,
    orgs: ["skill-orgs"] as const,
    bladehubInstalled: ["bladehub-installed-skills"] as const,
    bladehubCatalog,
    bladehubCatalogSorted: (userId: Id, sort: string) => [...bladehubCatalog(userId), sort] as const,
  },
  solutionEditor: {
    skillDirs: (sessionId: Id, scope?: string) =>
      scope === undefined
        ? (["solution-skills-dirs", id(sessionId)] as const)
        : (["solution-skills-dirs", id(sessionId), scope] as const),
    skillFiles: (sessionId: Id, scope: string, skillIds: readonly string[]) =>
      ["solution-skills-files", id(sessionId), scope, skillIds] as const,
    skillsMeta: (sessionId: Id) => ["solution-skills-meta", id(sessionId)] as const,
    relationshipGraph: (sessionId: Id) => ["solution-relationship-graph", id(sessionId)] as const,
    tree: (sessionId: Id, rootDir: string, part?: "skills" | "roles") =>
      part === undefined
        ? (["solution-tree", id(sessionId), rootDir] as const)
        : (["solution-tree", id(sessionId), rootDir, part] as const),
    visualization: (sessionId: Id, part: "solution-yaml" | "roles-agents" | "skills-overview") =>
      ["solution-visualization", id(sessionId), part] as const,
  },
  solutions: {
    listPage: ["solutions", "list-page"] as const,
    sessions: (solutionId: Id) => ["solutions", "sessions", id(solutionId)] as const,
  },
  solutionApps: {
    state: (sessionId: Id) => ["solution-app-state", id(sessionId)] as const,
    sessions: (solutionId: Id, registryId: Id) =>
      ["solution-app-sessions", id(solutionId), id(registryId)] as const,
    uiConfig: (solutionId: Id, sourceSessionId: Id) =>
      ["solution-ui-config", id(solutionId), id(sourceSessionId)] as const,
    layoutModule: (solutionId: Id, buildId: Id, entryUrl: string) =>
      ["solution-layout-module", id(solutionId), id(buildId), entryUrl] as const,
  },
  prodSolutions: {
    list: ["prod-solution", "list"] as const,
    dag: (solutionId: Id) => ["prod-solution", "dag", id(solutionId)] as const,
    dagVersions: (solutionId: Id) => ["prod-solution", "dag", id(solutionId), "versions"] as const,
    dagVersion: (solutionId: Id, version: Id) =>
      ["prod-solution", "dag", id(solutionId), "version", id(version)] as const,
    architecture: (solutionId: Id) => ["prod-solution", "architecture", id(solutionId)] as const,
    architectureVersions: (solutionId: Id) =>
      ["prod-solution", "architecture", id(solutionId), "versions"] as const,
    architectureVersion: (solutionId: Id, version: Id) =>
      ["prod-solution", "architecture", id(solutionId), "version", id(version)] as const,
  },
  prodAgents: {
    list: ["prod-agents", "list"] as const,
    runtimes: ["prod-agents", "runtimes"] as const,
    catalogSolutions: ["prod-agents", "catalog", "solutions"] as const,
    detail: (agentId: Id) => ["prod-agents", "detail", id(agentId)] as const,
    workspaceReferences: (agentId: Id) => ["prod-agents", "workspace-references", id(agentId)] as const,
    designSessions: ["prod-agent-design", "sessions"] as const,
  },
  prodUsers: {
    list: ["prod-users", "list"] as const,
  },
  eliteDesign: {
    sessions: ["elite-design-sessions"] as const,
  },
  daemons: {
    list: ["daemon-list"] as const,
  },
  agentBoard: {
    all: ["agent-board"] as const,
    projects: ["agent-board", "projects"] as const,
    project: (projectId: Id) => ["agent-board", "project", id(projectId)] as const,
    drafts: ["agent-board", "drafts"] as const,
    assignableUsers: ["agent-board", "assignable-users"] as const,
    members: (projectId: Id) => ["agent-board", "members", id(projectId)] as const,
    agentConfigs: (projectId: Id) => ["agent-board", "agent-configs", id(projectId)] as const,
    publishedApps: (projectId: Id) => ["agent-board", "published-apps", id(projectId)] as const,
    boardTasks: (projectId: Id) => ["agent-board", "board-tasks", id(projectId)] as const,
    boardTaskSummary: ["agent-board", "board-task-summary"] as const,
    boardTaskEvents: (projectId: Id, taskId: Id) =>
      ["agent-board", "board-task-events", id(projectId), id(taskId)] as const,
    boardTaskReport: (projectId: Id, sessionId: Id) =>
      ["agent-board", "board-task-report", id(projectId), id(sessionId)] as const,
    projectSessions: (projectId: Id) => ["agent-board", "sessions", id(projectId)] as const,
    gitStatus: (projectId: Id) => ["agent-board", "git-status", id(projectId)] as const,
    gitDiff: (projectId: Id, path?: string) =>
      path === undefined
        ? (["agent-board", "git-diff", id(projectId)] as const)
        : (["agent-board", "git-diff", id(projectId), path] as const),
    gitLog: (projectId: Id) => ["agent-board", "git-log", id(projectId)] as const,
    gitCommit: (projectId: Id, sha: string) => ["agent-board", "git-commit", id(projectId), sha] as const,
    gitCommitDiff: (projectId: Id, sha: string, path: string | undefined) =>
      ["agent-board", "git-commit-diff", id(projectId), sha, path] as const,
    gitBranches: (projectId: Id) => ["agent-board", "git-branches", id(projectId)] as const,
  },
  appDev: {
    templates: ["app-dev", "templates"] as const,
    templateDetail: (templateId: string) => ["app-dev", "template-detail", templateId] as const,
    importDirectories: (path: string) => ["factory-import-directories", path] as const,
    previewSession: (sessionId: Id) => ["app-dev-preview-session", id(sessionId)] as const,
    previewProbe: (sessionId: Id, url: string | null) =>
      ["app-dev-preview-probe", id(sessionId), url] as const,
  },
  computers: {
    daemonList: ["daemon-list"] as const,
    accountComputers: ["account-computers"] as const,
    upgradeStatus: ["computer-upgrade-status"] as const,
    sandboxLimits: ["sandbox-limits"] as const,
    sandboxUserLimits: ["sandbox-limits", "users"] as const,
    // Prefix for the picker's search pages; invalidated as a group after any
    // rule change because the results exclude users that already have a rule.
    sandboxUserDirectory: ["sandbox-limit-directory"] as const,
  },
  settings: {
    memoryPreference: ["user-preferences", "memory.enabled"] as const,
    platformVersion: ["platform-version"] as const,
    daemonInstallVersion: ["platform-version", "daemon-upgrade"] as const,
    systemInfo: ["system-info"] as const,
    apiKeys: ["api-keys"] as const,
    envBuckets: ["env-buckets"] as const,
    platformEnv: ["platform-env"] as const,
    platformEnvReadonly: ["platform-env-readonly"] as const,
    skillsList: ["skills-list"] as const,
    userProfile: (userId: Id) => ["user-profile", id(userId)] as const,
  },
  models: {
    adminConfig: ["admin-model-config"] as const,
    catalog: ["model-config"] as const,
    dryRunAll: ["model-dryrun"] as const,
    dryRunSaved: (modelId: Id) => ["model-dryrun", id(modelId), "saved"] as const,
    dryRunDraft: (modelId: Id, params: unknown) =>
      ["model-dryrun", id(modelId), "draft", params] as const,
    probeRun: (runId: Id) => ["model-probe-run", id(runId)] as const,
  },
  admin: {
    unit: ["admin", "unit"] as const,
    admins: ["admin-list"] as const,
    dashboardSummary: (range: string) => ["admin-dashboard-summary", range] as const,
    dashboardTrends: (range: string, bucket: string) =>
      ["admin-dashboard-trends", range, bucket] as const,
    llmCacheStats: (range: string, interval: string, source: string) =>
      ["cache-stats", range, interval, source] as const,
    asrSettings: ["asr-settings"] as const,
    sentrySettings: ["sentry-settings"] as const,
    siteNotice: ["site-notice-settings"] as const,
    webAccess: ["web-access"] as const,
    ops: {
      results: ["admin-ops", "results"] as const,
      overviewAll: ["admin-ops", "results", "overview"] as const,
      overview: (suffix: string) => ["admin-ops", "results", "overview", suffix] as const,
      list: (kind: string, suffix: string) => ["admin-ops", "results", kind, suffix] as const,
      tags: ["admin-ops", "results", "tags"] as const,
      batches: ["admin-ops", "results", "batches"] as const,
      sessionDetails: (url: string | null) => ["admin-ops", "results", "session-details", url] as const,
      settings: ["admin-ops", "settings"] as const,
    },
  },
}

/**
 * 缓存默认值：`main.tsx` 的 QueryClient 默认 `staleTime` 30 秒。
 *
 * 由 socket 事件维护新鲜度的查询不靠这个默认值，在查询上显式展开 `SOCKET_MAINTAINED`：
 * 数据变化靠事件触发失效，挂载时不因“过期”再拉一次。只有事件确实覆盖了这份数据的全部
 * 变化来源时才能用——漏掉的来源会让界面一直停在旧数据上。
 */
export const SOCKET_MAINTAINED = { staleTime: Number.POSITIVE_INFINITY } as const
