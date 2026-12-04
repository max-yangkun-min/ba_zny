import { usePackProfileStore } from "../stores/pack-profile-store"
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
import { useSkillStats } from "../hooks/use-skill-stats"
import { useConnectionStore } from "../stores/connection-store"
import { useRuntimeFeaturesStore } from "../stores/runtime-features-store"
import {
  ConnectorAccountsSection,
  ConnectorComputerSection,
  ConnectorPhoneSection,
} from "./connector-sections"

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
  voiceWorkletUrl,
  useConnection: useGlobalConnection,
  useSessionSkills,
  useSkillStats,
  useContextStats,
  useBackgroundTasks,
  useSessionDataInvalidation,
  ConnectorComputerSection,
  ConnectorPhoneSection,
  ConnectorAccountsSection,
}

export function useBuiltinInputServices(): RichInputServices {
  const voiceEnabled = useRuntimeFeaturesStore((state) => state.asrEnabled)
  const hidden = usePackProfileStore((state) => state.profile?.hidden)
  return useMemo(() => ({
    ...staticServices,
    voiceEnabled,
    connectorSections: {
      plugins: !hidden?.includes("composer.connector.plugins"),
      computers: !hidden?.includes("composer.connector.computers"),
      accounts: !hidden?.includes("composer.connector.accounts"),
    },
  }), [voiceEnabled, hidden])
}
