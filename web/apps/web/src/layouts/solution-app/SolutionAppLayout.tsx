import type { SolutionAppUiConfig } from "@blade-hq/agent-kit/react"
import { solutionsApi } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"
import { Redirect, useRoute } from "wouter"
import { SolutionAppList } from "./SolutionAppList"
import { SolutionAppCreate } from "./SolutionAppCreate"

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
  const [matched, params] = useRoute<{ solutionId: string }>("/sol/:solutionId")
  const solutionId = matched ? params?.solutionId : null

  if (!solutionId) return <Redirect to="/chat" />

  return <SolutionAppPage solutionId={solutionId} page="list" />
}

export function SolutionAppCreateRoute() {
  const [matched, params] = useRoute<{ solutionId: string }>("/sol/:solutionId/new")
  const solutionId = matched ? params?.solutionId : null

  if (!solutionId) return <Redirect to="/chat" />

  return <SolutionAppPage solutionId={solutionId} page="create" />
}

function SolutionAppPage({ solutionId, page }: { solutionId: string; page: "list" | "create" }) {
  const { data: uiConfigRaw, isLoading } = useQuery({
    queryKey: ["solution-ui-config", solutionId],
    queryFn: async () => {
      try {
        const text = await solutionsApi.fetchSolutionFile(solutionId, "ui.json")
        return JSON.parse(text) as SolutionAppUiConfig
      } catch {
        return null
      }
    },
    staleTime: 5 * 60_000,
  })

  const uiConfig = useMemo<SolutionAppUiConfig>(() => {
    if (uiConfigRaw?.branding) return uiConfigRaw
    return FALLBACK_UI_CONFIG
  }, [uiConfigRaw])

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <p>加载中...</p>
      </div>
    )
  }

  if (page === "create") {
    return <SolutionAppCreate solutionId={solutionId} uiConfig={uiConfig} />
  }

  return <SolutionAppList solutionId={solutionId} uiConfig={uiConfig} />
}
