import {
  type DagPayload,
  type DagVersion,
  type DagVersionListItem,
  type ProdSolution,
  prodSolutionApi,
} from "@blade-hq/agent-kit"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, Clock3, GitBranch, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { SimpleDagFlowEditor } from "./SimpleDagFlowEditor"

const TAB_ITEMS = ["方案", "智能体", "技能"] as const

type EditorMode = "visual" | "text"

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function parseDagText(value: string): DagPayload["steps"] {
  const parsed = JSON.parse(value)
  if (!Array.isArray(parsed)) {
    throw new Error("DSL JSON 必须是 steps 数组")
  }
  return parsed
}

export function ProdSolutionPage() {
  const [matched, params] = useRoute("/studio/prod_solution/:prodSolutionId")
  const currentId = matched ? params?.prodSolutionId ?? null : null
  const [, setLocation] = useLocation()
  const [activeTab, setActiveTab] = useState<(typeof TAB_ITEMS)[number]>("方案")
  const queryClient = useQueryClient()

  const listQuery = useQuery({
    queryKey: ["prod-solution", "list"],
    queryFn: () => prodSolutionApi.listProdSolutions(),
  })

  const createMutation = useMutation({
    mutationFn: (request: { name: string; description?: string }) =>
      prodSolutionApi.createProdSolution(request),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "list"] })
      setLocation(`/studio/prod_solution/${created.id}`)
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (solutionId: string) => prodSolutionApi.deleteProdSolution(solutionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "list"] })
    },
  })

  const currentSolution = useMemo(() => {
    const items = listQuery.data ?? []
    return items.find((item) => item.id === currentId) ?? null
  }, [currentId, listQuery.data])

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <aside className="w-72 border-r border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] p-4">
        <div className="mb-5 text-xl font-semibold">方案工作区</div>
        <div className="space-y-2">
          {TAB_ITEMS.map((item) => (
            <button
              className={`w-full rounded-lg px-3 py-2 text-left text-sm font-medium transition ${
                activeTab === item
                  ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
              }`}
              key={item}
              onClick={() => setActiveTab(item)}
              type="button"
            >
              {item}
            </button>
          ))}
        </div>
      </aside>

      <main className="flex-1 overflow-hidden">
        {activeTab !== "方案" ? (
          <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            {activeTab}模块建设中
          </div>
        ) : currentSolution ? (
          <ProdSolutionEditor
            solution={currentSolution}
            onBackToList={() => setLocation("/studio/prod_solution")}
          />
        ) : (
          <SolutionListPanel
            creating={createMutation.isPending}
            deleting={deleteMutation.isPending}
            loading={listQuery.isLoading}
            solutions={listQuery.data ?? []}
            onCreate={() => {
              const name = `新方案-${new Date().toLocaleString("zh-CN", { hour12: false })}`
              createMutation.mutate({ name, description: "" })
            }}
            onDelete={(solutionId) => {
              deleteMutation.mutate(solutionId)
            }}
            onSelect={(solutionId) => setLocation(`/studio/prod_solution/${solutionId}`)}
          />
        )}
      </main>
    </div>
  )
}

function SolutionListPanel({
  solutions,
  loading,
  creating,
  deleting,
  onCreate,
  onDelete,
  onSelect,
}: {
  solutions: ProdSolution[]
  loading: boolean
  creating: boolean
  deleting: boolean
  onCreate: () => void
  onDelete: (solutionId: string) => void
  onSelect: (solutionId: string) => void
}) {
  return (
    <section className="h-full overflow-y-auto p-5">
      <div className="mx-auto max-w-5xl">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <div className="text-xl font-semibold">方案列表</div>
            <div className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">选择一个方案进入流程编辑</div>
          </div>
          <button
            className="inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-sm"
            disabled={creating}
            onClick={onCreate}
            type="button"
          >
            <Plus className="h-4 w-4" />
            新建方案
          </button>
        </div>

        {loading ? (
          <div className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
        ) : solutions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[hsl(var(--border))] p-6 text-sm text-[hsl(var(--muted-foreground))]">
            还没有方案，点击“新建方案”开始。
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {solutions.map((solution) => (
              <div
                className="relative rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
                key={solution.id}
              >
                <button
                  className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  disabled={deleting}
                  onClick={() => {
                    if (!window.confirm(`确认删除方案「${solution.name}」吗？`)) {
                      return
                    }
                    onDelete(solution.id)
                  }}
                  title="删除方案"
                  type="button"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                <button className="block w-full text-left" onClick={() => onSelect(solution.id)} type="button">
                  <div className="truncate pr-8 text-sm font-semibold">{solution.name}</div>
                  <div className="mt-1 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                    {solution.description || "暂无说明"}
                  </div>
                  <div className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                    最近更新：{formatDateTime(solution.updated_at)}
                  </div>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

function ProdSolutionEditor({
  solution,
  onBackToList,
}: {
  solution: ProdSolution
  onBackToList: () => void
}) {
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<EditorMode>("visual")
  const [showHistory, setShowHistory] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [draftDag, setDraftDag] = useState<DagPayload>({ steps: [], viewport: { x: 0, y: 0, zoom: 1 } })
  const [draftText, setDraftText] = useState("")
  const [textError, setTextError] = useState<string | null>(null)

  const dagQuery = useQuery({
    queryKey: ["prod-solution", "dag", solution.id],
    queryFn: () => prodSolutionApi.getCurrentDag(solution.id),
  })

  const versionsQuery = useQuery({
    queryKey: ["prod-solution", "dag", solution.id, "versions"],
    queryFn: () => prodSolutionApi.listDagVersions(solution.id),
  })

  const versionPreviewQuery = useQuery({
    enabled: selectedVersion !== null,
    queryKey: ["prod-solution", "dag", solution.id, "version", selectedVersion],
    queryFn: () => prodSolutionApi.getDagVersion(solution.id, selectedVersion as number),
  })

  const baseDag = dagQuery.data
  const previewDag = versionPreviewQuery.data
  const effectiveDag: DagVersion | undefined = previewDag ?? baseDag
  const isPreview = selectedVersion !== null
  const flowSyncKey = isPreview
    ? `preview:${selectedVersion ?? "none"}`
    : `draft:${baseDag?.version ?? 0}`

  useEffect(() => {
    if (!baseDag || selectedVersion !== null) {
      return
    }
    const nextDag: DagPayload = {
      steps: baseDag.steps,
      viewport: baseDag.viewport ?? { x: 0, y: 0, zoom: 1 },
    }
    setDraftDag(nextDag)
    setDraftText(prettyJson(nextDag.steps))
    setTextError(null)
  }, [baseDag, selectedVersion])

  const handleDagChange = useCallback((nextDag: DagPayload) => {
    setDraftDag(nextDag)
    setDraftText(prettyJson(nextDag.steps))
  }, [])

  const publishMutation = useMutation({
    mutationFn: () => prodSolutionApi.publishDag(solution.id, { dag: draftDag, message: "发布" }),
    onSuccess: () => {
      setSelectedVersion(null)
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "dag", solution.id] })
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "dag", solution.id, "versions"] })
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "list"] })
    },
  })

  const deleteVersionMutation = useMutation({
    mutationFn: (version: number) => prodSolutionApi.deleteVersion(solution.id, version),
    onSuccess: () => {
      setSelectedVersion(null)
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "dag", solution.id] })
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "dag", solution.id, "versions"] })
    },
  })

  const validateMutation = useMutation({
    mutationFn: async () => prodSolutionApi.validateDag(solution.id, draftDag),
  })

  const applyTextToDag = () => {
    try {
      const steps = parseDagText(draftText)
      setDraftDag({ ...draftDag, steps })
      setTextError(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : "文本解析失败"
      setTextError(message)
    }
  }

  return (
    <div className="relative flex h-full flex-col">
      <header className="border-b border-[hsl(var(--border))] p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <button
              className="mb-2 inline-flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))]"
              onClick={onBackToList}
              type="button"
            >
              <ArrowLeft className="h-3 w-3" />
              返回方案列表
            </button>
            <div className="text-lg font-semibold">{solution.name}</div>
            <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              当前状态：{solution.status} · 当前版本：{solution.current_dag_version}
            </div>
          </div>
          <button
            className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]"
            onClick={() => setShowHistory((current) => !current)}
            type="button"
          >
            <Clock3 className="h-3 w-3" />
            版本档案
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            className={`rounded-lg px-3 py-1.5 text-sm ${
              mode === "visual"
                ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                : "border border-[hsl(var(--border))]"
            }`}
            onClick={() => setMode("visual")}
            type="button"
          >
            可视化编辑
          </button>
          <button
            className={`rounded-lg px-3 py-1.5 text-sm ${
              mode === "text"
                ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                : "border border-[hsl(var(--border))]"
            }`}
            onClick={() => setMode("text")}
            type="button"
          >
            文本编辑
          </button>
          <button
            className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-sm"
            disabled={publishMutation.isPending || isPreview}
            onClick={() => publishMutation.mutate()}
            type="button"
          >
            {publishMutation.isPending ? "发布中..." : "发布版本"}
          </button>
          <button
            className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-sm"
            disabled={validateMutation.isPending || isPreview}
            onClick={() => validateMutation.mutate()}
            type="button"
          >
            校验流程
          </button>
          {isPreview ? (
            <button
              className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-sm"
              onClick={() => setSelectedVersion(null)}
              type="button"
            >
              返回当前版本
            </button>
          ) : null}
        </div>

        {validateMutation.data ? (
          <div className="mb-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs">
            {validateMutation.data.ok
              ? "校验通过"
              : `校验失败：${validateMutation.data.errors.map((item) => item.message).join("；")}`}
          </div>
        ) : null}

        {mode === "visual" ? (
          <div className="h-[calc(100vh-240px)] overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            {!effectiveDag ? (
              <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
            ) : (
              <SimpleDagFlowEditor
                key={flowSyncKey}
                dag={{
                  steps: isPreview ? effectiveDag.steps : (draftDag.steps.length > 0 ? draftDag.steps : effectiveDag.steps),
                  viewport: effectiveDag.viewport,
                }}
                editable={!isPreview}
                onChange={handleDagChange}
              />
            )}
          </div>
        ) : (
          <div>
            <textarea
              className="h-[calc(100vh-290px)] w-full resize-none rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 font-mono text-xs leading-5"
              onChange={(event) => setDraftText(event.target.value)}
              value={draftText}
            />
            <div className="mt-2 flex items-center gap-2">
              <button
                className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-sm"
                disabled={isPreview}
                onClick={applyTextToDag}
                type="button"
              >
                应用文本到画布
              </button>
              {textError ? <span className="text-xs text-red-500">{textError}</span> : null}
            </div>
          </div>
        )}
      </div>

      {showHistory ? (
        <div className="absolute right-4 top-20 z-20 h-[calc(100%-6rem)] w-80 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 shadow-xl">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-sm font-semibold">历史版本</div>
            <button
              className="text-xs text-[hsl(var(--muted-foreground))]"
              onClick={() => setShowHistory(false)}
              type="button"
            >
              关闭
            </button>
          </div>
          <div className="space-y-2">
            {(versionsQuery.data ?? []).map((item: DagVersionListItem) => (
              <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2" key={item.version}>
                <button
                  className="w-full text-left"
                  onClick={() => setSelectedVersion(item.version)}
                  type="button"
                >
                  <div className="flex items-center justify-between text-sm font-medium">
                    <span>v{item.version}</span>
                    <div className="flex gap-1">
                      {item.is_published ? (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">已发布</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{item.message || "无备注"}</div>
                  <div className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">{formatDateTime(item.created_at)}</div>
                </button>
                <div className="mt-2 flex gap-2">
                  <button
                    className="inline-flex items-center gap-1 rounded border border-[hsl(var(--border))] px-2 py-1 text-[11px]"
                    onClick={() => {
                      if (!window.confirm("恢复将覆盖当前未提交的编辑内容，确认恢复？")) return
                      const preview = queryClient.getQueryData<DagVersion>(
                        ["prod-solution", "dag", solution.id, "version", item.version],
                      )
                      if (preview) {
                        setDraftDag({ steps: preview.steps, viewport: preview.viewport })
                        setDraftText(prettyJson(preview.steps))
                      } else {
                        prodSolutionApi.getDagVersion(solution.id, item.version).then((v) => {
                          setDraftDag({ steps: v.steps, viewport: v.viewport })
                          setDraftText(prettyJson(v.steps))
                        })
                      }
                      setSelectedVersion(null)
                    }}
                    type="button"
                  >
                    <GitBranch className="h-3 w-3" />
                    恢复
                  </button>
                  <button
                    className="inline-flex items-center gap-1 rounded border border-red-200 px-2 py-1 text-[11px] text-red-500 hover:bg-red-50"
                    onClick={() => {
                      if (!window.confirm(`确认删除版本 v${item.version}？`)) return
                      deleteVersionMutation.mutate(item.version)
                    }}
                    type="button"
                  >
                    <Trash2 className="h-3 w-3" />
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
