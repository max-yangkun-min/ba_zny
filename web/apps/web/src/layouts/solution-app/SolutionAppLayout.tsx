import type { SolutionAppUiConfig } from "@/agent"
import { sessionsApi, solutionsApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"
import { queryKeys } from "@/lib/query-keys"
import { Redirect, useParams, useSearch } from "wouter"
import { SolutionAppList } from "./SolutionAppList"
import { SolutionAppCreate } from "./SolutionAppCreate"
import {
  newSessionSolutionInput,
  publishedSolutionRefId,
  solutionIdFromRoute,
} from "@/lib/solution-route"

const FALLBACK_UI_CONFIG: SolutionAppUiConfig = {
  branding: {
    name: "Solution App",
    icon_text: "S",
  },
  list: {
    title: "项目列表",
    create_button: "新建项目",
  },
  create: {
    title: "创建项目",
    submit_button: "创建",
    sections: [
      {
        id: "intent",
        title: "任务描述",
        fields: [
          {
            id: "description",
            kind: "textarea",
            label: "描述",
            placeholder: "请描述你的任务...",
          },
        ],
      },
      {
        id: "upload",
        title: "上传材料",
        fields: [{ id: "files", kind: "file-upload" }],
      },
    ],
  },
}

export function SolutionAppListRoute() {
  const { solutionId } = useParams<{ solutionId: string }>()

  if (!solutionId) return <Redirect to="/chat" />

  return <SolutionAppPage solutionId={solutionIdFromRoute(solutionId)} page="list" />
}

export function SolutionAppCreateRoute() {
  const { solutionId } = useParams<{ solutionId: string }>()

  if (!solutionId) return <Redirect to="/chat" />

  return <SolutionAppPage solutionId={solutionIdFromRoute(solutionId)} page="create" />
}

function SolutionAppPage({ solutionId, page }: { solutionId: string; page: "list" | "create" }) {
  const search = useSearch()
  const searchParams = new URLSearchParams(search)
  const sourceSessionId = searchParams.get("source_session_id")?.trim() || null
  const {
    data: sourceSession,
    isError: isSourceSessionError,
    isLoading: isSourceSessionLoading,
  } = useQuery({
    queryKey: ["session", sourceSessionId, "solution-app-source"],
    queryFn: () => sessionsApi.getSession(sourceSessionId ?? ""),
    enabled: Boolean(sourceSessionId),
  })
  const sessionSolutionInput = newSessionSolutionInput(
    solutionId,
    sourceSessionId,
    sourceSession?.solution_ref,
  )
  const { data: uiConfigRaw, isLoading } = useQuery({
    queryKey: queryKeys.solutionApps.uiConfig(solutionId, sourceSessionId),
    queryFn: async () => {
      try {
        let text: string
        if (sourceSessionId) {
          text = await solutionsApi.fetchSessionSolutionFile(sourceSessionId, "ui.json")
        } else {
          if (sessionSolutionInput.kind !== "latest") {
            throw new Error("缺少可读取的正式 Solution 来源")
          }
          text = await solutionsApi.fetchLatestSolutionFile(
            sessionSolutionInput.solutionRef,
            "ui.json",
          )
        }
        return JSON.parse(text) as SolutionAppUiConfig
      } catch {
        return null
      }
    },
    staleTime: 0,
    refetchOnMount: "always",
  })

  const navigationParams = new URLSearchParams()
  if (sourceSessionId) navigationParams.set("source_session_id", sourceSessionId)
  const navigationSuffix = navigationParams.size > 0 ? `?${navigationParams.toString()}` : ""
  const sourceSolutionId = sourceSession?.solution_id?.trim() || sourceSession?.solution?.id || null
  const registryId =
    sessionSolutionInput.kind === "latest"
      ? publishedSolutionRefId(sessionSolutionInput.solutionRef)
      : null

  const uiConfig = useMemo<SolutionAppUiConfig>(() => {
    if (uiConfigRaw?.branding) return uiConfigRaw
    return FALLBACK_UI_CONFIG
  }, [uiConfigRaw])

  if (isLoading || isSourceSessionLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <p>加载中...</p>
      </div>
    )
  }

  if (
    sourceSessionId &&
    (isSourceSessionError || !sourceSession?.solution || sourceSolutionId !== solutionId)
  ) {
    return (
      <div className="flex min-h-screen items-center justify-center px-6 text-center text-sm text-muted-foreground">
        <p>这个项目入口已经失效，请从仍可访问的项目会话重新进入。</p>
      </div>
    )
  }

  if (page === "create") {
    return (
      <SolutionAppCreate
        solutionId={solutionId}
        sessionSolutionInput={sessionSolutionInput}
        navigationSuffix={navigationSuffix}
        uiConfig={uiConfig}
      />
    )
  }

  return (
    <SolutionAppList
      solutionId={solutionId}
      registryId={registryId}
      navigationSuffix={navigationSuffix}
      uiConfig={uiConfig}
    />
  )
}
