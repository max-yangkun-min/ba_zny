/**
 * 富输入的数据来源：宿主覆盖了就用宿主的（内置 Web 的 React Query 缓存、全局 store），
 * 否则用基于 BladeClient 的默认实现。覆盖点见 `RichInputServices`（internal 入口）。
 */
import type { BackgroundTask, ConnectionStatus, SessionContextStats } from "@blade-hq/agent-client/internal"
import { useMemo, useRef } from "react"
import {
  type InputConnection,
  type InputDataState,
  type InputKnowledgeBase,
  type InputModelCatalog,
  type InputModelPreferences,
  type InputSessionSkill,
  type InputSkillStats,
  useRichInputServices,
} from "../chat/runtime/input-services"
import { useSessionState } from "../chat/runtime/session-source"
import { useBladeClient } from "../context"
import { fetchClientQuery } from "./lib/client-query"
import {
  refreshClientSessionSkills,
  useClientBackgroundTasks,
  useClientContextStats,
  useClientSessionSkills,
  useClientSkillStats,
} from "./lib/session-data"
import { useClientModelCatalog, useClientModelPreferences } from "./model/model-data"

export {
  type ConnectorComputerSectionProps,
  type InputConnection,
  type InputDataState,
  type InputKnowledgeBase,
  type InputModelCatalog,
  type InputModelOption,
  type InputModelPreferences,
  type InputSessionSkill,
  type InputSkillStats,
  type RichInputServices,
  RichInputServicesProvider,
  useRichInputServices,
} from "../chat/runtime/input-services"

export function useModelCatalog(): InputModelCatalog {
  const use = useRichInputServices().useModelCatalog ?? useClientModelCatalog
  return use()
}

export function useModelPreferences(): InputModelPreferences {
  const use = useRichInputServices().useModelPreferences ?? useClientModelPreferences
  return use()
}

type KnowledgeBaseListResponse = InputKnowledgeBase[] | { items?: InputKnowledgeBase[] }

function loadKnowledgeBases(client: ReturnType<typeof useBladeClient>): Promise<InputKnowledgeBase[]> {
  return client.json<KnowledgeBaseListResponse>("GET", "/api/registry/kb").then((response) =>
    (Array.isArray(response) ? response : (response?.items ?? [])).filter((item) => typeof item?.id === "number"),
  )
}

/** 默认：菜单打开时才拉知识库清单（blade_hub `/api/kb`），一分钟内复用。 */
function useClientKnowledgeBaseLoader(): () => Promise<InputKnowledgeBase[]> {
  const client = useBladeClient()
  return useMemo(
    () => () => fetchClientQuery(client, "knowledge-bases", loadKnowledgeBases, { staleMs: 60_000 }),
    [client],
  )
}

export function useKnowledgeBaseLoader(): () => Promise<InputKnowledgeBase[]> {
  const use = useRichInputServices().useKnowledgeBaseLoader ?? useClientKnowledgeBaseLoader
  return use()
}

function useSessionConnection(sessionId: string | null): InputConnection {
  const connection = useSessionState(sessionId, (state) => state.connection)
  const status: ConnectionStatus = sessionId ? connection : "connected"
  const everConnected = useRef(false)
  if (status === "connected") everConnected.current = true
  return { status, reconnectAttempt: 0, hasEverConnected: everConnected.current }
}

/** 连接情况：宿主给了就用宿主的（内置 Web 看全局连接），否则看当前会话。 */
export function useComposerConnectionInfo(sessionId: string | null): InputConnection {
  const use = useRichInputServices().useConnection ?? useSessionConnection
  return use(sessionId)
}

export function useComposerConnection(sessionId: string | null): ConnectionStatus {
  return useComposerConnectionInfo(sessionId).status
}

export function useSessionSkills(sessionId: string | null): InputDataState<InputSessionSkill[]> {
  const use = useRichInputServices().useSessionSkills ?? useClientSessionSkills
  return use(sessionId)
}

export function useSkillStats(sessionId: string | null): InputDataState<InputSkillStats> {
  const use = useRichInputServices().useSkillStats ?? useClientSkillStats
  return use(sessionId)
}

export function useContextStats(sessionId: string | null): InputDataState<SessionContextStats> {
  const use = useRichInputServices().useContextStats ?? useClientContextStats
  return use(sessionId)
}

export function useBackgroundTaskList(sessionId: string | null): InputDataState<BackgroundTask[]> {
  const use = useRichInputServices().useBackgroundTasks ?? useClientBackgroundTasks
  return use(sessionId)
}

function useClientSessionDataInvalidation() {
  const client = useBladeClient()
  return useMemo(
    () => ({
      filesUploaded: (_sessionId: string) => {},
      pluginsChanged: (sessionId: string) => refreshClientSessionSkills(client, sessionId),
    }),
    [client],
  )
}

/** 附件上传、插件开关之后让相关数据刷新。 */
export function useSessionDataInvalidation() {
  const use = useRichInputServices().useSessionDataInvalidation ?? useClientSessionDataInvalidation
  return use()
}
