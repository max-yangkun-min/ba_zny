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

/** 查询被 `enabled: false` 挡住时调用方可能还没有 ID，空值原样留在 key 里（不会发请求）。 */
type Id = string | number | null | undefined

const id = (value: Id) => (value == null ? value : String(value))

export const queryKeys = {
  sessions: {
    all: ["sessions"] as const,
    /** `GET /api/sessions/:id`：会话详情的唯一 key（AgentSession 进入会话也读这里，见 agent/runtime/session-cache.ts）。 */
    detail: (sessionId: Id) => ["sessions", id(sessionId), "detail"] as const,
    /** `GET /api/sessions/:id/skill-info` */
    skillInfo: (sessionId: Id) => ["sessions", id(sessionId), "skill-info"] as const,
    /** 桌面侧栏分页列表的前缀（后面按用户、筛选追加）。 */
    homeSidebar: () => ["sessions", "home-sidebar"] as const,
    /** 移动端抽屉分页列表的前缀（后面按用户追加）。 */
    mobileDrawer: () => ["sessions", "mobile-drawer"] as const,
    /** `GET /api/sessions/:id/solution-info` */
    solutionInfo: (sessionId: Id) => ["sessions", id(sessionId), "solution-info"] as const,
  },
  chatGroups: {
    /** `GET /api/chat-groups`（按前缀失效时用 exact，避免带上子查询）。 */
    list: () => ["chat-groups"] as const,
    detail: (groupId: Id) => ["chat-groups", id(groupId)] as const,
    /** 分组子会话分页列表的总前缀。 */
    sessionsAll: () => ["chat-groups", "sessions"] as const,
    /** 某个分组的子会话（分组页与侧栏都挂在这个前缀下）。 */
    sessions: (groupId: Id) => ["chat-groups", "sessions", id(groupId)] as const,
    /** 侧栏里某个分组的子会话分页：组 id 紧跟 "sessions"，分组页的前缀失效也能命中。 */
    sidebarSessions: (groupId: Id) => ["chat-groups", "sessions", id(groupId), "sidebar"] as const,
  },
  /**
   * `GET /api/sessions/:id/files/:path` 的文本内容。根名与会话副作用（agent/runtime/session-effects.ts）的文件变更失效
   * （`["session-file", sessionId, filePath]`）一致，文件变化时自动失效，不要另起 key。
   */
  sessionFiles: {
    text: (sessionId: Id, path: string) => ["session-file", id(sessionId), path] as const,
  },
  /** 技能中心与技能编辑器。 */
  skills: {
    /** 技能编辑器首页「开发中」列表（带会话）。 */
    developing: ["skill-editor", "developing-skills"] as const,
    /** 发布时可选的组织。 */
    orgs: ["skill-orgs"] as const,
    /** BladeHub 已安装技能；技能目录页也按这个 key 失效。 */
    bladehubInstalled: ["bladehub-installed-skills"] as const,
  },
  /** 方案编辑器（Solution 生成会话）里按会话读的工作区数据。 */
  solutionEditor: {
    /** `solution_name/skills/` 目录；带 scope 的是各 Tab 自己的列表，按会话前缀一起失效。 */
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
  /** 方案列表页（`/solutions`）。 */
  solutions: {
    listPage: ["solutions", "list-page"] as const,
    sessions: (solutionId: Id) => ["solutions", "sessions", id(solutionId)] as const,
  },
  /** Solution 应用（`/sol/:solutionId`）。 */
  solutionApps: {
    state: (sessionId: Id) => ["solution-app-state", id(sessionId)] as const,
    sessions: (solutionId: Id, registryId: Id) =>
      ["solution-app-sessions", id(solutionId), id(registryId)] as const,
    uiConfig: (solutionId: Id, sourceSessionId: Id) =>
      ["solution-ui-config", id(solutionId), id(sourceSessionId)] as const,
    layoutModule: (solutionId: Id, buildId: Id, entryUrl: string) =>
      ["solution-layout-module", id(solutionId), id(buildId), entryUrl] as const,
  },
  /** studio：生产 Solution、智能体、用户。 */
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
  /** 知识库（Hub 侧，没有 socket 推送）。 */
  knowledge: {
    /** 我的库列表；聊天输入框的 @ 联想（agent/hooks/use-registry.ts）共用这个 key。 */
    list: ["registry", "knowledge-bases"] as const,
    market: ["registry", "kb-market"] as const,
    detail: (kbId: Id) => ["registry", "kb-detail", id(kbId)] as const,
    docs: (kbId: Id) => ["registry", "kb-docs", id(kbId)] as const,
    netdisk: (path: string) => ["registry", "kb-netdisk", path] as const,
    platforms: ["kb", "platforms"] as const,
  },
  eliteDesign: {
    sessions: ["elite-design-sessions"] as const,
  },
  daemons: {
    /** `GET /api/daemon/instances`：账号下已连接的电脑（设置「设备与连接」与会话标题栏共用）。 */
    list: ["daemon-list"] as const,
  },
  /**
   * 软件工厂 `/api/agent-board/*`。第三段一律是项目 ID：删项目时按
   * `isFactoryProjectQuery`（任一段等于项目 ID）清掉整个项目的缓存，新 key 也要守这个形状。
   */
  agentBoard: {
    all: ["agent-board"] as const,
    /** `GET /projects`，全部可见项目。 */
    projects: ["agent-board", "projects"] as const,
    /** `GET /projects/:id` */
    project: (projectId: Id) => ["agent-board", "project", id(projectId)] as const,
    /** `GET /drafts` */
    drafts: ["agent-board", "drafts"] as const,
    /** `GET /assignable-users`（同组织花名册，不是项目成员） */
    assignableUsers: ["agent-board", "assignable-users"] as const,
    /** `GET /projects/:id/members` */
    members: (projectId: Id) => ["agent-board", "members", id(projectId)] as const,
    /** `GET /projects/:id/agent-configs` */
    agentConfigs: (projectId: Id) => ["agent-board", "agent-configs", id(projectId)] as const,
    /** `GET /projects/:id/published-apps` */
    publishedApps: (projectId: Id) => ["agent-board", "published-apps", id(projectId)] as const,
    /** `GET /api/agent-board/projects/:id/board-tasks`，缓存里是接口原样返回的数组。 */
    boardTasks: (projectId: Id) => ["agent-board", "board-tasks", id(projectId)] as const,
    /** `GET /api/agent-board/board-task-summary`，项目列表的每项目任务计数；任务变更推送时失效。 */
    boardTaskSummary: ["agent-board", "board-task-summary"] as const,
    /** `GET /projects/:id/board-tasks/:taskId/events` */
    boardTaskEvents: (projectId: Id, taskId: Id) =>
      ["agent-board", "board-task-events", id(projectId), id(taskId)] as const,
    /** 任务会话最后一轮助手回复的正文（`GET /api/sessions/:id/turns` 派生）。 */
    boardTaskReport: (projectId: Id, sessionId: Id) =>
      ["agent-board", "board-task-report", id(projectId), id(sessionId)] as const,
    /** `GET /api/agent-board/projects/:id/sessions`，缓存里是接口原样返回的数组。 */
    projectSessions: (projectId: Id) => ["agent-board", "sessions", id(projectId)] as const,
    /** `GET /projects/:id/git/status` */
    gitStatus: (projectId: Id) => ["agent-board", "git-status", id(projectId)] as const,
    /** `GET /projects/:id/git/diff`；只给项目 ID 时是整个项目的前缀，用来批量失效。 */
    gitDiff: (projectId: Id, path?: string) =>
      path === undefined
        ? (["agent-board", "git-diff", id(projectId)] as const)
        : (["agent-board", "git-diff", id(projectId), path] as const),
    /** `GET /projects/:id/git/log`（无限分页）。失效时要 reset：后续页带着旧 head 快照。 */
    gitLog: (projectId: Id) => ["agent-board", "git-log", id(projectId)] as const,
    /** `GET /projects/:id/git/commits/:sha` */
    gitCommit: (projectId: Id, sha: string) => ["agent-board", "git-commit", id(projectId), sha] as const,
    /** `GET /projects/:id/git/commits/:sha/diff` */
    gitCommitDiff: (projectId: Id, sha: string, path: string | undefined) =>
      ["agent-board", "git-commit-diff", id(projectId), sha, path] as const,
    /** `GET /projects/:id/git/branches` */
    gitBranches: (projectId: Id) => ["agent-board", "git-branches", id(projectId)] as const,
  },
  appDev: {
    /** `GET /api/app-dev/templates`（能力中心模板列表） */
    templates: ["app-dev", "templates"] as const,
    /** `GET /api/app-dev/templates/:id` */
    templateDetail: (templateId: string) => ["app-dev", "template-detail", templateId] as const,
    /** `GET /api/agent-board/workspace-runtime`：导入已有项目时可浏览的位置。 */
    workspaceRuntime: ["factory-workspace-runtime"] as const,
    /** `GET /api/agent-board/ls/:path`：导入已有项目时浏览的子文件夹。 */
    importDirectories: (path: string) => ["factory-import-directories", path] as const,
    /** 预览面板用的会话详情（`GET /api/sessions/:id`，只取 preview_url 与状态）。 */
    previewSession: (sessionId: Id) => ["app-dev-preview-session", id(sessionId)] as const,
    /** 服务端代理探测预览地址是否可达。 */
    previewProbe: (sessionId: Id, url: string | null) =>
      ["app-dev-preview-probe", id(sessionId), url] as const,
  },
  /** 电脑与设备。形状沿用迁移前的手写 key：会话顶栏、聊天侧的连接器菜单也在读这两份缓存。 */
  computers: {
    /** `GET /api/daemon/instances`：设置「设备与连接」与会话顶栏共用。 */
    daemonList: ["daemon-list"] as const,
    /** 账号电脑清单：首页与对话详情的连接器菜单共用，设备增删后由设置页失效。 */
    accountComputers: ["account-computers"] as const,
    /** `GET /api/users/me/computer-upgrade`：云电脑（持久沙盒）版本与可升级状态。 */
    upgradeStatus: ["computer-upgrade-status"] as const,
    /** `GET /api/admin/sandbox-limits` */
    sandboxLimits: ["sandbox-limits"] as const,
  },
  /** 设置弹窗里的个人设置。 */
  settings: {
    /** 用户偏好 `runtime.default`：默认电脑与智能体。 */
    runtimeDefault: ["runtime-default"] as const,
    /** 用户偏好 `memory.enabled`：不在启动偏好批量读取里，设置弹窗单独读。 */
    memoryPreference: ["user-preferences", "memory.enabled"] as const,
    /** `GET /api/version` */
    platformVersion: ["platform-version"] as const,
    /** `GET /api/daemon/install-script/version`：服务端提供的连接程序版本。 */
    daemonInstallVersion: ["platform-version", "daemon-upgrade"] as const,
    /** `GET /api/system-info` */
    systemInfo: ["system-info"] as const,
    apiKeys: ["api-keys"] as const,
    envBuckets: ["env-buckets"] as const,
    platformEnv: ["platform-env"] as const,
    platformEnvReadonly: ["platform-env-readonly"] as const,
    /** 环境变量页选技能用的技能清单。 */
    skillsList: ["skills-list"] as const,
    userProfile: (userId: Id) => ["user-profile", id(userId)] as const,
  },
  /** 模型配置（管理员）。 */
  models: {
    /** 管理员视角的模型与 Provider 配置。 */
    adminConfig: ["admin-model-config"] as const,
    /** 聊天侧的模型目录（`use-model-preferences`），保存模型配置后要刷新。 */
    catalog: ["model-config"] as const,
    dryRunAll: ["model-dryrun"] as const,
    dryRunSaved: (modelId: Id) => ["model-dryrun", id(modelId), "saved"] as const,
    dryRunDraft: (modelId: Id, params: unknown) =>
      ["model-dryrun", id(modelId), "draft", params] as const,
    probeRun: (runId: Id) => ["model-probe-run", id(runId)] as const,
  },
  /** 管理页（运营中心）。 */
  admin: {
    nav: ["admin-nav"] as const,
    admins: ["admin-list"] as const,
    dashboardSummary: (range: string) => ["admin-dashboard-summary", range] as const,
    dashboardTrends: (range: string, bucket: string) =>
      ["admin-dashboard-trends", range, bucket] as const,
    llmCacheStats: (range: string, interval: string, source: string) =>
      ["cache-stats", range, interval, source] as const,
    asrSettings: ["asr-settings"] as const,
    sentrySettings: ["sentry-settings"] as const,
    siteVisitsSettings: ["site-visits-settings"] as const,
    webAccess: ["web-access"] as const,
    ops: {
      /** 一轮分析跑完后整体失效的结果数据（不含分析设置：失效它会把正在编辑的设置表单冲掉）。 */
      results: ["admin-ops", "results"] as const,
      /** 所有时间范围的概况（按前缀失效用）。 */
      overviewAll: ["admin-ops", "results", "overview"] as const,
      overview: (suffix: string) => ["admin-ops", "results", "overview", suffix] as const,
      /** tasks / capabilities / issues / detours / compare 五个列表。 */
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
