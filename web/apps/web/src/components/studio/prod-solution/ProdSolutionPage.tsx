import {
  type DagPayload,
  type DagVersion,
  type DagVersionListItem,
  type ProdSolution,
  getSocket,
  prodSolutionApi,
  sessionsApi,
  useChatStore,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, Clock3, GitBranch, MessageSquare, Plus, Trash2, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { CenterPanel } from "../../layout/CenterPanel"
import { StudioSharedSidebar } from "../StudioSharedSidebar"
import { SimpleDagFlowEditor } from "./SimpleDagFlowEditor"

const DAG_SPEC_CONTENT = `# DAG DSL 编写说明

## 数据格式

\`\`\`json
[
  { "id": "step1", "type": "task", "name": "步骤名称", "next": ["step2"] }
]
\`\`\`

## 节点类型

| type | 说明 | 特有字段 |
|------|------|---------|
| start | 开始节点（必须且仅 1 个） | next: 后续步骤 ID 列表 |
| end | 结束节点（至少 1 个） | 无出边 |
| task | 普通任务 | next: 后续步骤 ID 列表 |
| parallel | 并行分支 | branches: 并行执行的步骤 ID 列表 |
| join | 收束 | next: 后续步骤 ID 列表 |
| if | 条件分支 | condition, true: [...], false: [...] |
| while | 循环 | condition, body: [...], next: [...] |

## 示例

\`\`\`json
[
  { "id": "start", "type": "start", "name": "开始", "next": ["check"] },
  { "id": "check", "type": "if", "name": "审核", "condition": "amount > 1000", "true": ["review"], "false": ["approve"] },
  { "id": "review", "type": "task", "name": "人工复审", "next": ["approve"] },
  { "id": "approve", "type": "task", "name": "通过", "next": ["end"] },
  { "id": "end", "type": "end", "name": "结束" }
]
\`\`\`

请将生成的 DAG 数据写入 /workspace/dag.json（纯 JSON 数组，不含其他包装）。
`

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
  const [matchedSolution, solutionParams] = useRoute("/studio/prod_solution/:prodSolutionId")
  const currentId = matchedSolution ? solutionParams?.prodSolutionId ?? null : null
  const [, setLocation] = useLocation()
  const queryClient = useQueryClient()

  const listQuery = useQuery({
    queryKey: ["prod-solution", "list"],
    queryFn: () => prodSolutionApi.listProdSolutions(),
  })

  const createMutation = useMutation({
    mutationFn: async (request: { name: string; description?: string; ai_assist: boolean; files?: File[] }) => {
      const session = await sessionsApi.createSessionWithRequest({ intent: request.name })
      if (request.files && request.files.length > 0) {
        await sessionsApi.uploadFiles(session.session_id, ".", request.files)
      }
      return prodSolutionApi.createProdSolution({
        name: request.name,
        description: request.description,
        session_id: session.session_id,
        ai_assist: request.ai_assist,
      })
    },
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
      <StudioSharedSidebar
        activeKey="solution"
        onGoSolution={() => setLocation("/studio/prod_solution/")}
        onGoAgent={async () => {
          const list = await queryClient.fetchQuery({
            queryKey: ["prod-agents", "list", false],
            queryFn: () => prodSolutionApi.listAgents(false),
          })
          const firstId = list[0]?.id
          if (firstId) {
            setLocation(`/studio/prod_agents/${firstId}`)
            return
          }
          setLocation("/studio/prod_agents")
        }}
      />

      <main className="flex-1 overflow-hidden p-5">
        <div className="h-full grid grid-cols-1 gap-4 lg:grid-cols-[minmax(260px,320px)_minmax(700px,1fr)]">
          <SolutionListPanel
            creating={createMutation.isPending}
            deleting={deleteMutation.isPending}
            loading={listQuery.isLoading}
            selectedId={currentId}
            solutions={listQuery.data ?? []}
            onCreate={(request) => createMutation.mutate(request)}
            onDelete={(solutionId) => {
              deleteMutation.mutate(solutionId)
              if (currentId === solutionId) {
                setLocation("/studio/prod_solution/")
              }
            }}
            onSelect={(solutionId) => setLocation(`/studio/prod_solution/${solutionId}`)}
          />
          <div className="min-h-0 overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            {currentSolution ? (
              <ProdSolutionEditor
                solution={currentSolution}
                onBackToList={() => setLocation("/studio/prod_solution/")}
              />
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
                请选择一个方案查看详情
              </div>
            )}
          </div>
        </div>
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
  selectedId,
}: {
  solutions: ProdSolution[]
  loading: boolean
  creating: boolean
  deleting: boolean
  selectedId: string | null
  onCreate: (request: { name: string; description?: string; ai_assist: boolean; files?: File[] }) => void
  onDelete: (solutionId: string) => void
  onSelect: (solutionId: string) => void
}) {
  const [showDialog, setShowDialog] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [aiAssist, setAiAssist] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleCreate = () => {
    if (!name.trim()) return
    onCreate({
      name: name.trim(),
      description: description.trim() || undefined,
      ai_assist: aiAssist,
      files: uploadedFiles.length > 0 ? uploadedFiles : undefined,
    })
    setShowDialog(false)
    setName("")
    setDescription("")
    setAiAssist(false)
    setUploadedFiles([])
  }

  return (
    <section className="min-h-0 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div>
        <div className="mb-4 flex items-center justify-between">
          <div>
            <div className="text-base font-semibold">方案列表</div>
          </div>
          <button
            className="inline-flex items-center gap-2 rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
            disabled={creating}
            onClick={() => setShowDialog(true)}
            type="button"
          >
            <Plus className="h-4 w-4" />
            {creating ? "创建中..." : "新建方案"}
          </button>
        </div>

        {loading ? (
          <div className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
        ) : solutions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[hsl(var(--border))] p-6 text-sm text-[hsl(var(--muted-foreground))]">
            还没有方案，点击"新建方案"开始。
          </div>
        ) : (
          <div className="space-y-2">
            {solutions.map((solution) => (
              <div
                className={`relative rounded-lg border p-3 ${
                  selectedId === solution.id
                    ? "border-[hsl(var(--primary))] bg-[hsl(var(--muted)/0.35)]"
                    : "border-[hsl(var(--border))] bg-[hsl(var(--card))]"
                }`}
                key={solution.id}
              >
                <button
                  className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  disabled={deleting}
                  onClick={() => {
                    if (!window.confirm(`确认删除方案「${solution.name}」吗？`)) return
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

      {showDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-lg rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">新建方案</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowDialog(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <span className="mb-1 block text-sm">方案名称</span>
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：订单审批流程"
                />
              </div>
              <div>
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述方案的业务场景和目标"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="ai-assist"
                  checked={aiAssist}
                  onChange={(e) => setAiAssist(e.target.checked)}
                  className="h-4 w-4 rounded border-[hsl(var(--border))]"
                />
                <label htmlFor="ai-assist" className="cursor-pointer text-sm">生成基本编排(AI辅助)</label>
              </div>
              <div>
                <span className="mb-1 block text-sm">上传参考资料（可选）</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    选择文件
                  </button>
                  <span className="text-xs text-[hsl(var(--muted-foreground))]">上传到会话临时区供 AI 参考</span>
                </div>
                {uploadedFiles.length > 0 ? (
                  <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                    已选择：{uploadedFiles.map((f) => f.name).join("、")}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">未选择文件</p>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) setUploadedFiles(Array.from(e.target.files))
                    e.target.value = ""
                  }}
                />
              </div>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm"
                onClick={() => setShowDialog(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={!name.trim() || creating}
                onClick={handleCreate}
              >
                {creating ? "创建中..." : "确认创建"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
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
  const [chatCollapsed, setChatCollapsed] = useState(true)
  const sessionId = solution.session_id ?? null
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  // 进入编辑页时激活 session，CenterPanel 自动关联
  useEffect(() => {
    if (sessionId) setActiveSession(sessionId)
  }, [sessionId, setActiveSession])
  const chatMessages = useChatStore((s) => (sessionId ? s.messages[sessionId] : undefined))
  const specWrittenRef = useRef(false)

  // 写入 dag-spec.md 到工作区
  useEffect(() => {
    if (!sessionId || specWrittenRef.current) return
    specWrittenRef.current = true
    void sessionsApi.writeFile(sessionId, "dag-spec.md", DAG_SPEC_CONTENT)
  }, [sessionId])

  // AI 辅助：自动发送初始提示词
  useEffect(() => {
    if (!sessionId || !solution.ai_assist) return
    // Wait for history to load; only auto-send when loaded and truly empty.
    if (!chatMessages) return
    if (chatMessages.length > 0) return
    const key = `dag-kickoff:${solution.id}`
    if (window.sessionStorage.getItem(key)) return
    window.sessionStorage.setItem(key, "1")
    const parts = [`请为方案「${solution.name}」设计流程。`]
    if (solution.description) parts.push(`描述：${solution.description}`)
    parts.push("请根据 /tmp/dag-spec.md 中的规范生成 DAG，写入 /workspace/dag.json。")
    setChatCollapsed(false)
    getSocket().send(sessionId, parts.join("\n"))
  }, [sessionId, solution, chatMessages])

  // 轮询读取工作区 dag.json → 同步到编辑器（与 factory 的 topics-list.json 同步机制一致）
  const isStreaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  const prevDagFileRef = useRef<string | null>(null)
  const dagFileQuery = useQuery({
    queryKey: ["dag-file-sync", sessionId],
    queryFn: async (): Promise<DagPayload["steps"] | null> => {
      if (!sessionId) return null
      try {
        const res = await fetch(`/api/sessions/${sessionId}/files/${encodeURIComponent("dag.json")}`)
        if (!res.ok) return null
        const text = await res.text()
        const parsed = JSON.parse(text)
        return Array.isArray(parsed) ? (parsed as DagPayload["steps"]) : null
      } catch { return null }
    },
    enabled: !!sessionId,
    refetchInterval: 3000,
    refetchIntervalInBackground: true,
  })
  useEffect(() => {
    const steps = dagFileQuery.data
    if (!steps || !Array.isArray(steps)) return
    // 用户刚编辑过 5 秒内不从文件同步，避免覆盖用户修改
    if (Date.now() - lastUserEditRef.current < 5000) return
    const key = JSON.stringify(steps)
    if (key === prevDagFileRef.current) return
    prevDagFileRef.current = key
    setDraftDag({ steps, viewport: { x: 0, y: 0, zoom: 1 } })
    setDraftText(prettyJson(steps))
  }, [dagFileQuery.data])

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
    prevDagFileRef.current = JSON.stringify(nextDag.steps)
    setTextError(null)
  }, [baseDag, selectedVersion])

  const lastUserEditRef = useRef(0)
  const handleDagChange = useCallback((nextDag: DagPayload) => {
    setDraftDag(nextDag)
    setDraftText(prettyJson(nextDag.steps))
    prevDagFileRef.current = JSON.stringify(nextDag.steps)
    lastUserEditRef.current = Date.now()
  }, [])

  const validateBeforePublish = useCallback((): string | null => {
    const steps = draftDag.steps
    const starts = steps.filter((s) => s.type === "start")
    const ends = steps.filter((s) => s.type === "end")
    if (starts.length !== 1) return `必须有且仅有 1 个开始节点，当前有 ${starts.length} 个`
    if (ends.length < 1) return "至少需要 1 个结束节点"
    // 检查从开始节点出发能否到达所有结束节点
    const endIds = new Set(ends.map((s) => s.id))
    const stepMap = new Map(steps.map((s) => [s.id, s]))
    const reachable = new Set<string>()
    const queue = [starts[0].id]
    while (queue.length > 0) {
      const id = queue.shift()!
      if (reachable.has(id)) continue
      reachable.add(id)
      const step = stepMap.get(id)
      if (!step) continue
      for (const t of step.next ?? []) queue.push(t)
      for (const t of step.branches ?? []) queue.push(t)
      for (const t of step.true ?? []) queue.push(t)
      for (const t of step.false ?? []) queue.push(t)
      for (const t of step.body ?? []) queue.push(t)
    }
    const unreachableEnds = ends.filter((e) => !reachable.has(e.id))
    if (unreachableEnds.length > 0) return "存在从开始节点无法到达的结束节点"
    // 检查是否有非结束的叶子节点（没有出边且不是 end 类型）
    for (const step of steps) {
      if (step.type === "end" || step.type === "start") continue
      const hasOut = (step.next?.length ?? 0) + (step.branches?.length ?? 0) +
        (step.true?.length ?? 0) + (step.false?.length ?? 0) + (step.body?.length ?? 0)
      if (hasOut === 0 && reachable.has(step.id)) return `节点「${step.name}」没有连接到结束节点`
    }
    return null
  }, [draftDag])

  const publishMutation = useMutation({
    mutationFn: () => {
      const error = validateBeforePublish()
      if (error) throw new Error(error)
      return prodSolutionApi.publishDag(solution.id, { dag: draftDag, message: "发布" })
    },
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
          <div className="flex items-center gap-2">
            {sessionId ? (
              <button
                className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]"
                onClick={() => setChatCollapsed(!chatCollapsed)}
                type="button"
              >
                <MessageSquare className="h-3 w-3" />
                {chatCollapsed ? "AI 辅助" : "收起对话"}
              </button>
            ) : null}
            <button
              className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]"
              onClick={() => setShowHistory((current) => !current)}
              type="button"
            >
              <Clock3 className="h-3 w-3" />
              版本档案
            </button>
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* AI 对话面板 */}
        {!chatCollapsed && sessionId ? (
          <section className="flex h-full w-96 shrink-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
              <span className="text-sm font-medium">AI 辅助</span>
              <button
                type="button"
                className="rounded border px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
                onClick={() => setChatCollapsed(true)}
              >
                ×
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              <CenterPanel />
            </div>
          </section>
        ) : null}

        {/* 编辑器主区域 */}
        <div className="min-w-0 flex-1 overflow-hidden p-4">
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
            onClick={() => {
              publishMutation.reset()
              publishMutation.mutate()
            }}
            type="button"
          >
            {publishMutation.isPending ? "发布中..." : "发布版本"}
          </button>
          {publishMutation.isError ? (
            <span className="text-xs text-red-500">{publishMutation.error.message}</span>
          ) : null}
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
