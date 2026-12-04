import type { ConnectorSections } from "../../components/connector-panel-types"
/**
 * 富输入（`@blade-hq/agent-react/rich-input`）可替换的数据来源与宿主部件。富输入对每一项都有基于
 * BladeClient 的默认实现（插件侧栏直接用默认）；内置 Web 只在要和自己的 React Query 缓存、
 * 全局 store 打通的地方覆盖，或补上只有它有的部件（远程电脑、外部账号）。
 *
 * 这个上下文放在 internal 入口：内置 Web 在应用根部提供它，不必为此引入富输入的依赖。
 * hook 形式的注入点必须是稳定引用（模块常量），输入框无条件调用。
 */
import type { BackgroundTask, ConnectionStatus, SessionContextStats } from "@blade-hq/agent-client/internal"
import { type ComponentType, createContext, type ReactNode, useContext } from "react"

/** 模型目录（`GET /api/config/models`）。 */
export interface InputModelOption {
  id: string
  label: string
  inputModalities?: string[]
  supportsImage?: boolean
  thinkingAvailable?: boolean
  reasoningLevels?: string[]
  defaultReasoningLevel?: string
  /** A model from the user's own service, not one the platform provides. */
  personal?: boolean
}

export interface InputModelCatalog {
  models: InputModelOption[]
  defaultModel: string
  thinkingAvailable: boolean
  unavailableProviderIds: string[]
  unavailableModelIds: string[]
  isLoading: boolean
  isFetching: boolean
  refresh: () => Promise<void>
}

export interface InputModelPreferences {
  /** 用户上次选的模型（新建会话时优先用）。 */
  preferredModel: string | null
  setPreferredModel: (modelId: string) => void
  /** 各模型上次选的推理强度（模型 id → 档位）。 */
  reasoningLevels: Record<string, string>
  setReasoningLevel: (modelId: string, level: string) => void
}

/** 偏好里存的是 JSON 字符串（模型 id → 档位）；坏数据当作没有。 */
export function parseModelReasoningLevels(value: string | null | undefined): Record<string, string> {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === "string" && Boolean(entry[1]),
      ),
    )
  } catch {
    return {}
  }
}

export interface InputSessionSkill {
  skill_id: string
  display_name?: string | null
  description: string
  local: boolean
  builtin?: boolean
}

export interface InputSkillStats {
  loaded_skill_count: number
  loaded_skill_names: string[]
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export interface InputConnection {
  status: ConnectionStatus
  /** 正在第几次重连（0 表示没有在重连）。 */
  reconnectAttempt: number
  hasEverConnected: boolean
}

export interface InputDataState<T> {
  data: T | undefined
  loading: boolean
  error: unknown
}

export interface ConnectorComputerSectionProps {
  sessionId: string | null
  query: string
  excludedSelection?: string[]
  onExcludedSelectionChange?: (ids: string[]) => void
  /** 收起连接器面板（打开设置之类的动作前调用）。 */
  closePanel: () => void
}

export interface ConnectorPhoneSectionProps {
  sessionId: string | null
  query: string
  pendingSelection?: string[]
  onPendingSelectionChange?: (ids: string[]) => void
  /** 收起连接器面板（打开设置之类的动作前调用）。 */
  closePanel: () => void
}

export interface RichInputServices {
  useModelCatalog?: () => InputModelCatalog
  useModelPreferences?: () => InputModelPreferences
  /** 知识库清单（`@` 菜单打开时才调用）。 */
  /** 语音是否可用（部署可以关掉）；默认不可用，不显示麦克风。 */
  voiceEnabled?: boolean
  /** 语音的 AudioWorklet 脚本地址。 */
  voiceWorkletUrl?: string
  /** 连接状态；默认读当前会话的连接状态（没有会话时视为已连接）。 */
  useConnection?: (sessionId: string | null) => InputConnection
  useSessionSkills?: (sessionId: string | null) => InputDataState<InputSessionSkill[]>
  useSkillStats?: (sessionId: string | null) => InputDataState<InputSkillStats>
  useContextStats?: (sessionId: string | null) => InputDataState<SessionContextStats>
  useBackgroundTasks?: (sessionId: string | null) => InputDataState<BackgroundTask[]>
  /** 宿主在这些变化后刷新自己的缓存（文件树、技能状态）。 */
  useSessionDataInvalidation?: () => {
    filesUploaded: (sessionId: string) => void
    pluginsChanged: (sessionId: string) => void
  }
  connectorSections?: ConnectorSections
  /** 连接器面板里的「电脑」分区；不提供时不显示。 */
  ConnectorComputerSection?: ComponentType<ConnectorComputerSectionProps>
  /** 连接器面板里的「手机」分区，渲染在「电脑」下面；不提供时不显示。 */
  ConnectorPhoneSection?: ComponentType<ConnectorPhoneSectionProps>
  /** 连接器面板里的「外部账号」分区；不提供时不显示。 */
  ConnectorAccountsSection?: ComponentType<{ query: string; closePanel: () => void }>
}

const RichInputServicesContext = createContext<RichInputServices>({})

export function RichInputServicesProvider({ value, children }: { value: RichInputServices; children: ReactNode }) {
  return <RichInputServicesContext.Provider value={value}>{children}</RichInputServicesContext.Provider>
}

export function useRichInputServices(): RichInputServices {
  return useContext(RichInputServicesContext)
}
