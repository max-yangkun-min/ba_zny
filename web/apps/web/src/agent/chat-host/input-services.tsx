/**
 * 内置 Web 给富输入的覆盖：模型目录与偏好、知识库、会话技能与统计、后台任务都用内置 Web 的
 * React Query 缓存（设置页、事件桥的失效共用一份），连接状态用全局连接 store，语音按部署开关，
 * 连接器面板补上远程电脑与外部账号两个分区。其余能力用 agent-react 富输入的默认实现。
 */
import type { InputConnection, InputDataState, InputSessionSkill, RichInputServices } from "@blade-hq/agent-react/internal"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo } from "react"
import { listSessionSkills } from "../api/skills"
import { useBackgroundTasks } from "../hooks/use-background-tasks"
import { useContextStats } from "../hooks/use-context-stats"
import { useInputModelPreferences, useModelConfig } from "../hooks/use-model-preferences"
import { fetchKnowledgeBases } from "../hooks/use-registry"
import { useSkillStats } from "../hooks/use-skill-stats"
import { useConnectionStore } from "../stores/connection-store"
import { useRuntimeFeaturesStore } from "../stores/runtime-features-store"
import { ConnectorAccountsSection, ConnectorComputerSection } from "./connector-sections"

function useKnowledgeBaseLoader() {
  const queryClient = useQueryClient()
  return useMemo(() => () => fetchKnowledgeBases(queryClient), [queryClient])
}

function useGlobalConnection(): InputConnection {
  const status = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  return { status, reconnectAttempt, hasEverConnected }
}

function useSessionSkills(sessionId: string | null): InputDataState<InputSessionSkill[]> {
  const query = useQuery({
    queryKey: ["session-skills", sessionId],
    queryFn: ({ signal }) => listSessionSkills(sessionId ?? "", { signal }),
    enabled: Boolean(sessionId),
  })
  return { data: query.data, loading: query.isLoading, error: query.error }
}

function useSessionDataInvalidation() {
  const queryClient = useQueryClient()
  return useMemo(
    () => ({
      filesUploaded: (sessionId: string) => {
        void queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
      },
      // 插件开关会改变「本次已加载技能」，面板收起后这些查询还在缓存里：
      // 不失效的话数字和悬停列表会最多陈旧到下一次轮询，而窗口聚焦刷新
      // 在全站是关掉的，用户没有别的入口看到变化。
      pluginsChanged: (sessionId: string) => {
        void queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] })
        void queryClient.invalidateQueries({ queryKey: ["skill-stats", sessionId] })
      },
    }),
    [queryClient],
  )
}

const voiceWorkletUrl = `${import.meta.env.BASE_URL ?? "/"}asr/pcm-worklet.js`

const staticServices: Omit<RichInputServices, "voiceEnabled"> = {
  useModelCatalog: useModelConfig,
  useModelPreferences: useInputModelPreferences,
  useKnowledgeBaseLoader,
  voiceWorkletUrl,
  useConnection: useGlobalConnection,
  useSessionSkills,
  useSkillStats,
  useContextStats,
  useBackgroundTasks,
  useSessionDataInvalidation,
  ConnectorComputerSection,
  ConnectorAccountsSection,
}

/** 语音开关随部署配置变化（设置页可改），其余是模块常量。 */
export function useBuiltinInputServices(): RichInputServices {
  const voiceEnabled = useRuntimeFeaturesStore((state) => state.asrEnabled)
  return useMemo(() => ({ ...staticServices, voiceEnabled }), [voiceEnabled])
}
