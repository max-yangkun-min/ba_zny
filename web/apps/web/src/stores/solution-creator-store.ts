import { create } from "zustand"
import { load as parseYamlDocument } from "js-yaml"
import { apiFetchResponse, LayoutType } from "@/agent"
import {
  detectSolutionRoot,
  ensureSolutionRootForSave,
  joinSolutionPath,
  DEFAULT_SOLUTION_ROOT,
  formatSolutionRootLabel,
  isServerReachable,
} from "../components/solution-creator/solution-workspace"

// ── Helper Types ─────────────────────────────────────────────────────────

interface WorkspaceFileInfo {
  name: string
  is_dir: boolean
}

// ── Step 定义 ─────────────────────────────────────────────────────────

export type WizardStepId =
  | "basic-config"
  | "skill-config"
  | "role-definition"
  | "prompt-design"
  | "health-check"

export interface WizardStepConfig {
  id: WizardStepId
  label: string
  description: string
  required: boolean
}

export const WIZARD_STEPS: WizardStepConfig[] = [
  { id: "basic-config", label: "基本信息", description: "名称、布局与开场白", required: true },
  { id: "skill-config", label: "技能配置", description: "导入或上传技能（可选）", required: false },
  { id: "role-definition", label: "角色定义", description: "角色定位与能力", required: true },
  { id: "prompt-design", label: "提示词设计", description: "System Prompt 模板", required: true },
  { id: "health-check", label: "验证测试", description: "检查配置完整性", required: true },
]

// ── 表单数据类型 ──────────────────────────────────────────────────────

export interface BasicInfoForm {
  id: string
  name: string
  version: string
  description: string
  target_user: string
  usage_scenarios: string[]
  layout_type: LayoutType
  initial_mode: "planning" | "executing"
  initial_message: string
}

export interface RoleForm {
  id: string
  name: string
  description: string
  initial_message: string
  capabilities: string[]
  constraints: string
  prompt_template: string
}

export interface PromptDesignForm {
  system_prompt: string
  user_greeting: string
  constraints: string[]
}

export interface SkillConfigForm {
  imported_skills: string[]
  local_skills: string[]
}

export interface HealthIssue {
  step: WizardStepId
  field: string
  message: string
  severity: "error" | "warning"
}

export interface HealthStatus {
  solution_yaml_exists: boolean
  roles_directory_exists: boolean
  default_role_exists: boolean
  validation_errors: HealthIssue[]
}

export interface SyncFromWorkspaceResult {
  root: string
  rootLabel: string
  hasSolutionYaml: boolean
  roleCount: number
  skillCount: number
}

// ── 默认值 ───────────────────────────────────────────────────────────

export const DEFAULT_BASIC_INFO: BasicInfoForm = {
  id: "",
  name: "",
  version: "0.1.0",
  description: "",
  target_user: "",
  usage_scenarios: [],
  layout_type: LayoutType.Default,
  initial_mode: "executing",
  initial_message: "",
}

export const DEFAULT_ROLE: RoleForm = {
  id: "default",
  name: "默认角色",
  description: "",
  initial_message: "",
  capabilities: [],
  constraints: "",
  prompt_template: "",
}

export const DEFAULT_PROMPT_DESIGN: PromptDesignForm = {
  system_prompt: "",
  user_greeting: "",
  constraints: [],
}

export const DEFAULT_HEALTH_STATUS: HealthStatus = {
  solution_yaml_exists: false,
  roles_directory_exists: false,
  default_role_exists: false,
  validation_errors: [],
}

// ── Store 接口 ────────────────────────────────────────────────────────

interface SolutionCreatorState {
  // Wizard 导航
  currentStep: WizardStepId
  completedSteps: Set<WizardStepId>

  // 各步骤表单数据
  basicInfo: BasicInfoForm
  roleDefinitions: RoleForm[]
  promptDesign: PromptDesignForm
  skillConfig: SkillConfigForm

  // 健康检查状态
  healthStatus: HealthStatus

  // 持久化相关
  isDirty: boolean
  isLoading: boolean
  isSaving: boolean
  isSyncing: boolean
  lastSyncedAt: string | null
  sessionId: string | null
  solutionRoot: string

  // 内部：同步冷却
  _lastSyncTime: number
  _minSyncInterval: number

  // Actions
  setCurrentStep: (step: WizardStepId) => void
  markStepCompleted: (step: WizardStepId) => void

  // 表单更新
  updateBasicInfo: (data: Partial<BasicInfoForm>) => void
  updateRole: (roleId: string, data: Partial<RoleForm>) => void
  addRole: () => RoleForm
  removeRole: (roleId: string) => void
  updatePromptDesign: (data: Partial<PromptDesignForm>) => void
  updateSkillConfig: (data: Partial<SkillConfigForm>) => void

  // 校验
  validateCurrentStep: () => HealthIssue[]
  runHealthCheck: (sessionId: string) => Promise<HealthStatus>

  // 持久化
  saveToWorkspace: (sessionId: string) => Promise<void>
  loadFromWorkspace: (sessionId: string) => Promise<void>
  syncFromWorkspace: (sessionId: string, options?: { silent?: boolean }) => Promise<SyncFromWorkspaceResult>
  handleBridgeAction: (
    sessionId: string,
    action: string,
    payload?: Record<string, unknown>,
  ) => void
  reset: () => void
}

// ── YAML 生成器 ───────────────────────────────────────────────────────

function buildSolutionYaml(state: SolutionCreatorState): string {
  const lines: string[] = []
  const { basicInfo, roleDefinitions, skillConfig } = state

  lines.push(`id: ${basicInfo.id}`)
  lines.push(`name: ${basicInfo.name}`)
  lines.push("manifest_version: 3")
  lines.push(`version: ${basicInfo.version}`)

  if (basicInfo.description) {
    lines.push("description: >")
    for (const l of basicInfo.description.split("\n")) {
      lines.push(`  ${l}`)
    }
  }

  lines.push(`layout_type: ${basicInfo.layout_type}`)
  lines.push(`initial_mode: ${basicInfo.initial_mode}`)

  if (basicInfo.initial_message) {
    lines.push("initial_message: |")
    for (const l of basicInfo.initial_message.split("\n")) {
      lines.push(`  ${l}`)
    }
  }

  lines.push("skill_tools_enabled: true")

  if (skillConfig.imported_skills.length > 0) {
    lines.push("imported_skills:")
    for (const s of skillConfig.imported_skills) {
      lines.push(`  - ${s}`)
    }
  } else {
    lines.push("imported_skills: []")
  }

  lines.push("roles:")
  for (const role of roleDefinitions) {
    lines.push(`  - ${role.id}`)
  }

  return lines.join("\n")
}

function buildRoleYaml(role: RoleForm, skillConfig: SkillConfigForm): string {
  const lines: string[] = []

  lines.push(`id: ${role.id}`)
  lines.push(`name: ${role.name}`)
  lines.push("version: 0.1.0")

  if (role.description) {
    lines.push("description: >")
    for (const l of role.description.split("\n")) {
      lines.push(`  ${l}`)
    }
  }

  lines.push("layout_type: default")
  lines.push("initial_mode: executing")

  if (role.initial_message) {
    lines.push("initial_message: |")
    for (const l of role.initial_message.split("\n")) {
      lines.push(`  ${l}`)
    }
  }

  if (skillConfig.local_skills.length > 0) {
    lines.push("local_skills:")
    for (const skill of skillConfig.local_skills) {
      lines.push(`  - ${skill}`)
    }
  } else {
    lines.push("local_skills: []")
  }

  if (skillConfig.imported_skills.length > 0) {
    lines.push("imported_skills:")
    for (const skill of skillConfig.imported_skills) {
      lines.push(`  - ${skill}`)
    }
  } else {
    lines.push("imported_skills: []")
  }

  return lines.join("\n")
}

// ── Store 实现 ────────────────────────────────────────────────────────

export const useSolutionCreatorStore = create<SolutionCreatorState>((set, get) => ({
  currentStep: "basic-config",
  completedSteps: new Set(),

  basicInfo: { ...DEFAULT_BASIC_INFO },
  roleDefinitions: [{ ...DEFAULT_ROLE }],
  promptDesign: { ...DEFAULT_PROMPT_DESIGN },
  skillConfig: { imported_skills: [], local_skills: [] },

  healthStatus: { ...DEFAULT_HEALTH_STATUS },

  isDirty: false,
  isLoading: false,
  isSaving: false,
  isSyncing: false,
  lastSyncedAt: null,
  sessionId: null,
  solutionRoot: DEFAULT_SOLUTION_ROOT,

  setCurrentStep: (step) => set({ currentStep: step }),

  markStepCompleted: (step) =>
    set((state) => ({
      completedSteps: new Set([...state.completedSteps, step]),
    })),

  updateBasicInfo: (data) =>
    set((state) => ({
      basicInfo: { ...state.basicInfo, ...data },
      isDirty: true,
    })),

  updateRole: (roleId, data) =>
    set((state) => ({
      roleDefinitions: state.roleDefinitions.map((r) =>
        r.id === roleId ? { ...r, ...data } : r
      ),
      isDirty: true,
    })),

  addRole: () => {
    const newRole: RoleForm = {
      id: `role-${Date.now()}`,
      name: "",
      description: "",
      initial_message: "",
      capabilities: [],
      constraints: "",
      prompt_template: "",
    }
    set((state) => ({
      roleDefinitions: [...state.roleDefinitions, newRole],
      isDirty: true,
    }))
    return newRole
  },

  removeRole: (roleId) =>
    set((state) => ({
      roleDefinitions: state.roleDefinitions.filter((r) => r.id !== roleId),
      isDirty: true,
    })),

  updatePromptDesign: (data) =>
    set((state) => ({
      promptDesign: { ...state.promptDesign, ...data },
      isDirty: true,
    })),

  updateSkillConfig: (data) =>
    set((state) => ({
      skillConfig: { ...state.skillConfig, ...data },
      isDirty: true,
    })),

  validateCurrentStep: () => {
    const state = get()
    const errors: HealthIssue[] = []
    const step = state.currentStep

    if (step === "basic-config") {
      if (!state.basicInfo.id.trim()) {
        errors.push({ step, field: "id", message: "ID 不能为空", severity: "error" })
      } else if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(state.basicInfo.id)) {
        errors.push({ step, field: "id", message: "ID 格式不正确（英文小写+短横线）", severity: "error" })
      }
      if (!state.basicInfo.name.trim()) {
        errors.push({ step, field: "name", message: "名称不能为空", severity: "error" })
      }
      if (!state.basicInfo.version.trim()) {
        errors.push({ step, field: "version", message: "版本不能为空", severity: "error" })
      }
    }

    if (step === "role-definition") {
      for (const role of state.roleDefinitions) {
        if (!role.name.trim()) {
          errors.push({ step, field: "name", message: `角色 "${role.id}" 名称不能为空`, severity: "error" })
        }
      }
    }

    return errors
  },

  runHealthCheck: async (sessionId) => {
    const state = get()
    const root = state.solutionRoot || (await detectSolutionRoot(sessionId)) || DEFAULT_SOLUTION_ROOT
    const errors: HealthIssue[] = []

    let solutionYamlExists = false
    let rolesDirExists = false
    let defaultRoleExists = false

    // 检查 solution.yaml
    try {
      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, "solution.yaml"))}`,
        { expectOk: false },
      )
      if (resp.ok) {
        solutionYamlExists = true
        const text = await resp.text()
        const hasId = text.includes("id:")
        const hasName = text.includes("name:")
        const hasVersion = text.includes("version:")
        const hasLayout = text.includes("layout_type:")

        if (!hasId) errors.push({ step: "basic-config", field: "id", message: "solution.yaml 缺少 id 字段", severity: "error" })
        if (!hasName) errors.push({ step: "basic-config", field: "name", message: "solution.yaml 缺少 name 字段", severity: "error" })
        if (!hasVersion) errors.push({ step: "basic-config", field: "version", message: "solution.yaml 缺少 version 字段", severity: "error" })
        if (!hasLayout) errors.push({ step: "basic-config", field: "layout_type", message: "solution.yaml 缺少 layout_type 字段", severity: "error" })
      } else if (resp.status === 404) {
        errors.push({ step: "basic-config", field: "solution.yaml", message: "solution.yaml 未创建", severity: "error" })
      } else {
        errors.push({ step: "basic-config", field: "solution.yaml", message: `无法读取 solution.yaml (${resp.status})`, severity: "error" })
      }
    } catch (_e) {
      errors.push({ step: "basic-config", field: "solution.yaml", message: "网络错误，无法检查 solution.yaml", severity: "error" })
    }

    // 检查 roles/ 目录
    try {
      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(joinSolutionPath(root, "roles"))}`,
        { expectOk: false },
      )
      if (resp.ok) {
        rolesDirExists = true
        const files = (await resp.json()) as WorkspaceFileInfo[]
        const hasDefault = files.some((f) => f.is_dir && f.name === "default")
        defaultRoleExists = hasDefault
        if (!hasDefault) {
          errors.push({ step: "role-definition", field: "roles/default", message: "roles/default 目录不存在", severity: "error" })
        }
      } else {
        errors.push({ step: "role-definition", field: "roles", message: `无法读取 roles 目录 (${resp.status})`, severity: "error" })
      }
    } catch (_e) {
      errors.push({ step: "role-definition", field: "roles", message: "网络错误，无法检查 roles 目录", severity: "error" })
    }

    const newHealthStatus: HealthStatus = {
      solution_yaml_exists: solutionYamlExists,
      roles_directory_exists: rolesDirExists,
      default_role_exists: defaultRoleExists,
      validation_errors: errors,
    }
    set({ healthStatus: newHealthStatus })
    return newHealthStatus
  },

  saveToWorkspace: async (sessionId) => {
    set({ isSaving: true })
    const state = get()

    try {
      const root = await ensureSolutionRootForSave(
        sessionId,
        state.solutionRoot || DEFAULT_SOLUTION_ROOT,
        state.basicInfo.id,
      )
      set({ solutionRoot: root })

      // 保存 solution.yaml
      const yaml = buildSolutionYaml(get())
      const solResp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, "solution.yaml"))}`,
        {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: yaml }),
        expectOk: false,
        },
      )
      if (!solResp.ok) {
        throw new Error(`solution.yaml 保存失败 (${solResp.status})`)
      }

      // 保存每个角色
      for (const role of get().roleDefinitions) {
        const roleYaml = buildRoleYaml(role, get().skillConfig)
        const [roleYamlResp, agentsResp] = await Promise.all([
          apiFetchResponse(
            `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `roles/${role.id}/role.yaml`))}`,
            {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: roleYaml }),
            expectOk: false,
            },
          ),
          apiFetchResponse(
            `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `roles/${role.id}/AGENTS.md.j2`))}`,
            {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              content:
                role.prompt_template ||
                get().promptDesign.system_prompt ||
                `# ${role.name}\n\n你是一个 ${role.name}。\n`,
            }),
            expectOk: false,
            },
          ),
        ])
        if (!roleYamlResp.ok) {
          throw new Error(`roles/${role.id}/role.yaml 保存失败 (${roleYamlResp.status})`)
        }
        if (!agentsResp.ok) {
          throw new Error(`roles/${role.id}/AGENTS.md.j2 保存失败 (${agentsResp.status})`)
        }
      }

      set({ isDirty: false })
    } catch (e) {
      // Re-throw so caller can handle the error
      throw e instanceof Error ? e : new Error(String(e))
    } finally {
      set({ isSaving: false })
    }
  },

  loadFromWorkspace: async (sessionId) => {
    try {
      await get().syncFromWorkspace(sessionId, { silent: false })
    } catch {
      // 初次进入允许工作区尚无 Solution 文件，不阻断页面
    }
  },

  // 同步冷却：防止短时间内重复请求后端
  _lastSyncTime: 0,
  _minSyncInterval: 2000, // 最小同步间隔 2 秒

  syncFromWorkspace: async (sessionId, options = {}) => {
    // 冷却检查：silent 模式下短时间内不重复同步
    const now = Date.now()
    if (options.silent && now - get()._lastSyncTime < get()._minSyncInterval) {
      return {
        root: DEFAULT_SOLUTION_ROOT,
        rootLabel: formatSolutionRootLabel(DEFAULT_SOLUTION_ROOT),
        hasSolutionYaml: false,
        roleCount: 0,
        skillCount: 0,
      }
    }
    set({ _lastSyncTime: now })

    const silent = options.silent ?? true
    if (!silent) {
      set({ isLoading: true, sessionId })
    } else {
      set({ isSyncing: true, sessionId })
    }

    const result: SyncFromWorkspaceResult = {
      root: DEFAULT_SOLUTION_ROOT,
      rootLabel: formatSolutionRootLabel(DEFAULT_SOLUTION_ROOT),
      hasSolutionYaml: false,
      roleCount: 0,
      skillCount: 0,
    }

    try {
      // 传入当前 solutionRoot 作为 hint，优先检查该目录（如果已重命名）
      const currentRoot = get().solutionRoot
      const solutionRoot = await detectSolutionRoot(sessionId, currentRoot)

      if (solutionRoot === null) {
        // 如果后端不可达（网络错误），抛出明确提示，但不在 silent 模式下打断 UI
        const isBackendAvailable = await isServerReachable()
        if (!isBackendAvailable) {
          if (!silent) {
            throw new Error("后端服务未就绪（端口 8020），请确认后端已启动。")
          }
          return result
        }

        // 后端可用但未找到配置 — 这是正常状态（AI 还没写入文件）
        // silent 模式下静默返回，不抛异常
        if (silent) {
          return result
        }
        const hintMsg =
          currentRoot && currentRoot !== DEFAULT_SOLUTION_ROOT
            ? ` 请检查工作区是否存在 ${currentRoot}/ 目录。`
            : ""
        throw new Error(
          `工作区未找到 Solution 配置。请确认 example-solution/ 模板已生成，或 AI 已将文件写入工作区。${hintMsg}`,
        )
      }

      const root = solutionRoot ?? DEFAULT_SOLUTION_ROOT
      result.root = root
      result.rootLabel = formatSolutionRootLabel(root)
      set({ solutionRoot: root })

      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, "solution.yaml"))}`,
        { expectOk: false },
      )
      if (resp.ok) {
        const text = await resp.text()
        const parsed = parseYaml(text)

        // 跳过模板占位内容：id 仍为 my-solution 或 description 含"（描述"等占位标记
        const isTemplatePlaceholder =
          parsed.id === "my-solution" ||
          (typeof parsed.description === "string" && parsed.description.includes("（描述")) ||
          (typeof parsed.name === "string" && parsed.name === "我的解决方案")

        if (isTemplatePlaceholder) {
          // 是模板文件，不覆盖表单，跳过整个同步
          result.root = root
          result.rootLabel = formatSolutionRootLabel(root)
          return result
        }

        result.hasSolutionYaml = true
        set((state) => ({
          basicInfo: {
            ...state.basicInfo,
            id: typeof parsed.id === "string" ? parsed.id : "",
            name: typeof parsed.name === "string" ? parsed.name : "",
            version: typeof parsed.version === "string" ? parsed.version : "0.1.0",
            description: typeof parsed.description === "string" ? parsed.description : "",
            layout_type: (typeof parsed.layout_type === "string" ? parsed.layout_type : "default") as LayoutType,
            initial_mode: (typeof parsed.initial_mode === "string" ? parsed.initial_mode : "executing") as "planning" | "executing",
            initial_message: typeof parsed.initial_message === "string" ? parsed.initial_message : "",
          },
          skillConfig: {
            ...state.skillConfig,
            imported_skills: Array.isArray(parsed.imported_skills) ? parsed.imported_skills : [],
          },
          promptDesign: {
            ...state.promptDesign,
            user_greeting:
              typeof parsed.initial_message === "string" ? parsed.initial_message : state.promptDesign.user_greeting,
          },
          isDirty: false,
        }))
        if (typeof parsed.id === "string" && parsed.id && typeof parsed.name === "string" && parsed.name) {
          get().markStepCompleted("basic-config")
        }
      }

      // 模板内容已跳过，以下 roles/skills 读取只在非模板时执行
      if (result.hasSolutionYaml) {
        const rolesResp = await apiFetchResponse(
          `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(joinSolutionPath(root, "roles"))}`,
          { expectOk: false },
        )
      if (rolesResp.ok) {
        const files = (await rolesResp.json()) as WorkspaceFileInfo[]
        const roleDirs = files.filter((f) => f.is_dir)

        const loadedRoles: RoleForm[] = []
        for (const roleDir of roleDirs) {
          const [roleYamlResp, agentsResp] = await Promise.all([
            apiFetchResponse(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `roles/${roleDir.name}/role.yaml`))}`,
              { expectOk: false },
            ),
            apiFetchResponse(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `roles/${roleDir.name}/AGENTS.md.j2`))}`,
              { expectOk: false },
            ),
          ])

          if (roleYamlResp.ok) {
            const roleYaml = await roleYamlResp.text()
            const parsed = parseYaml(roleYaml)
            loadedRoles.push({
              id: roleDir.name,
              name: typeof parsed.name === "string" ? parsed.name : roleDir.name,
              description: typeof parsed.description === "string" ? parsed.description : "",
              initial_message: typeof parsed.initial_message === "string" ? parsed.initial_message : "",
              capabilities: [],
              constraints: "",
              prompt_template: agentsResp.ok ? await agentsResp.text() : "",
            })
            const localSkills = Array.isArray(parsed.local_skills) ? parsed.local_skills : []
            const importedFromRole = Array.isArray(parsed.imported_skills) ? parsed.imported_skills : []
            if (localSkills.length > 0 || importedFromRole.length > 0) {
              set((state) => ({
                skillConfig: {
                  local_skills: localSkills.length > 0 ? localSkills : state.skillConfig.local_skills,
                  imported_skills:
                    importedFromRole.length > 0 ? importedFromRole : state.skillConfig.imported_skills,
                },
              }))
            }
          }
        }

        result.roleCount = loadedRoles.length
        if (loadedRoles.length > 0) {
          set({ roleDefinitions: loadedRoles })
          get().markStepCompleted("role-definition")
          const defaultRole = loadedRoles.find((role) => role.id === "default") ?? loadedRoles[0]
          if (defaultRole?.prompt_template) {
            set((state) => ({
              promptDesign: {
                ...state.promptDesign,
                system_prompt: defaultRole.prompt_template,
              },
            }))
            get().markStepCompleted("prompt-design")
          }
        }
      }

      const skillsResp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(joinSolutionPath(root, "skills"))}`,
        { expectOk: false },
      )
      if (skillsResp.ok) {
        const skillEntries = (await skillsResp.json()) as WorkspaceFileInfo[]
        const workspaceSkills = skillEntries.filter((entry) => entry.is_dir).map((entry) => entry.name)
        result.skillCount = workspaceSkills.length
        if (workspaceSkills.length > 0) {
          set((state) => ({
            skillConfig: {
              ...state.skillConfig,
              local_skills: Array.from(new Set([...state.skillConfig.local_skills, ...workspaceSkills])),
            },
          }))
          get().markStepCompleted("skill-config")
        }
      }
      } // end if (result.hasSolutionYaml)

      // 未找到配置但无错误 — 在 silent 模式下不抛异常
      if (!result.hasSolutionYaml && result.roleCount === 0 && !silent) {
        throw new Error(
          `在 ${result.rootLabel} 下未找到 solution.yaml 或 roles/。请检查左侧工作区文件路径是否正确。`,
        )
      }

      set({ lastSyncedAt: new Date().toISOString(), isDirty: false })
      return result
    } finally {
      if (!silent) {
        set({ isLoading: false })
      } else {
        set({ isSyncing: false })
      }
    }
  },

  handleBridgeAction: (sessionId, action, payload = {}) => {
    const step = payload.step
    if (
      (action === "solution.creator.set_step" || typeof step === "string") &&
      isWizardStepId(step)
    ) {
      set({ currentStep: step })
    }

    if (typeof payload.basicInfo === "object" && payload.basicInfo) {
      get().updateBasicInfo(payload.basicInfo as Partial<BasicInfoForm>)
    }
    if (typeof payload.promptDesign === "object" && payload.promptDesign) {
      get().updatePromptDesign(payload.promptDesign as Partial<PromptDesignForm>)
    }
    if (typeof payload.skillConfig === "object" && payload.skillConfig) {
      get().updateSkillConfig(payload.skillConfig as Partial<SkillConfigForm>)
    }
    if (typeof payload.role === "object" && payload.role) {
      const rolePayload = payload.role as Partial<RoleForm> & { id?: string }
      const roleId = rolePayload.id ?? get().roleDefinitions[0]?.id ?? "default"
      get().updateRole(roleId, rolePayload)
    }

    const markCompleted = payload.markCompleted
    if (typeof markCompleted === "string" && isWizardStepId(markCompleted)) {
      get().markStepCompleted(markCompleted)
    }

    if (action === "solution.creator.sync" || action === "solution.creator.apply" || payload.sync === true) {
      void get().syncFromWorkspace(sessionId, { silent: true })
    }
  },

  reset: () =>
    set({
      currentStep: "basic-config",
      completedSteps: new Set(),
      basicInfo: { ...DEFAULT_BASIC_INFO },
      roleDefinitions: [{ ...DEFAULT_ROLE }],
      promptDesign: { ...DEFAULT_PROMPT_DESIGN },
      skillConfig: { imported_skills: [], local_skills: [] },
      healthStatus: { ...DEFAULT_HEALTH_STATUS },
      isDirty: false,
      isLoading: false,
      isSaving: false,
      isSyncing: false,
      lastSyncedAt: null,
      sessionId: null,
      solutionRoot: DEFAULT_SOLUTION_ROOT,
    }),
}))

function isWizardStepId(value: unknown): value is WizardStepId {
  return (
    value === "basic-config" ||
    value === "skill-config" ||
    value === "role-definition" ||
    value === "prompt-design" ||
    value === "health-check"
  )
}

// ── YAML 解析器 ────────────────────────────────────────────────────────

function parseYaml(content: string): Record<string, string | string[]> {
  const parsed = parseYamlDocument(content)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {}
  }

  const result: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") {
      result[key] = value
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => String(item))
    } else if (value != null) {
      result[key] = String(value)
    }
  }
  return result
}

// ── Selectors ─────────────────────────────────────────────────────────

export function useBasicInfo() {
  return useSolutionCreatorStore((s) => s.basicInfo)
}

export function useCurrentStep() {
  return useSolutionCreatorStore((s) => s.currentStep)
}

export function useCompletedSteps() {
  return useSolutionCreatorStore((s) => s.completedSteps)
}

export function useRoleDefinitions() {
  return useSolutionCreatorStore((s) => s.roleDefinitions)
}

export function usePromptDesign() {
  return useSolutionCreatorStore((s) => s.promptDesign)
}

export function useSkillConfig() {
  return useSolutionCreatorStore((s) => s.skillConfig)
}

export function useHealthStatus() {
  return useSolutionCreatorStore((s) => s.healthStatus)
}

export function useIsDirty() {
  return useSolutionCreatorStore((s) => s.isDirty)
}

export function useIsSaving() {
  return useSolutionCreatorStore((s) => s.isSaving)
}
