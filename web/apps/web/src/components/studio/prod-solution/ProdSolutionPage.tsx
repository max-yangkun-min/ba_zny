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
import { CheckCheck, Clock3, GitBranch, MessageSquare, Pencil, Play, Plus, Rows3, Trash2, Undo2, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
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
  const [hasUnpublishedChanges, setHasUnpublishedChanges] = useState(false)
  const confirmLeave = useCallback(() => {
    if (!hasUnpublishedChanges) return true
    return window.confirm("当前方案有未提交的改动，确认离开吗？")
  }, [hasUnpublishedChanges])
  const guardedSetLocation = useCallback((next: string) => {
    if (!confirmLeave()) return
    setLocation(next)
  }, [confirmLeave, setLocation])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnpublishedChanges) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [hasUnpublishedChanges])

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="solution"
        onGoSolution={() => guardedSetLocation("/studio/prod_solution/")}
        onGoAgent={() => guardedSetLocation("/studio/prod_agents")}
        onGoUser={() => guardedSetLocation("/studio/prod_users")}
        onGoWork={() => guardedSetLocation("/studio/prod_workspaces")}
        onGoSkill={() => guardedSetLocation("/studio/prod_agents/skills")}
        onGoDesign={() => guardedSetLocation("/studio/prod_agents/design")}
      />

      <main className="flex-1 overflow-hidden">
        <div className="h-full grid grid-cols-1 gap-0 lg:grid-cols-[minmax(220px,260px)_minmax(700px,1fr)]">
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
                guardedSetLocation("/studio/prod_solution/")
              }
            }}
            onSelect={(solutionId) => guardedSetLocation(`/studio/prod_solution/${solutionId}`)}
          />
          <div className="min-h-0 overflow-hidden border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            {currentSolution ? (
              <ProdSolutionEditor solution={currentSolution} onUnpublishedChange={setHasUnpublishedChanges} />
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
    <section className="min-h-0 overflow-y-auto bg-[hsl(var(--card))] p-4">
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
                className={`group relative rounded-lg border p-3 ${
                  selectedId === solution.id
                    ? "border-[hsl(var(--primary))] bg-[hsl(var(--muted)/0.35)]"
                    : "border-[hsl(var(--border))] bg-[hsl(var(--card))]"
                }`}
                key={solution.id}
              >
                <button className="block w-full text-left" onClick={() => onSelect(solution.id)} type="button">
                  <div className="truncate text-sm font-semibold">{solution.name}</div>
                  <div className="mt-1 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                    {solution.description || "暂无说明"}
                  </div>
                </button>
                <div className="mt-2 flex items-center justify-between opacity-0 transition-opacity group-hover:opacity-100">
                  <button
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                    onClick={() => {}}
                    title="开始"
                    type="button"
                  >
                    <Play className="h-3.5 w-3.5" />
                  </button>
                  <button
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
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
                </div>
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
  onUnpublishedChange,
}: {
  solution: ProdSolution
  onUnpublishedChange: (value: boolean) => void
}) {
  const [activeTab, setActiveTab] = useState<"flow" | "collab">("flow")
  const [agentQuery, setAgentQuery] = useState("")
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<EditorMode>("visual")
  const [showHistory, setShowHistory] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [draftDag, setDraftDag] = useState<DagPayload>({ steps: [], viewport: { x: 0, y: 0, zoom: 1 } })
  const [draftInitialized, setDraftInitialized] = useState(false)
  const [draftText, setDraftText] = useState("")
  const [textError, setTextError] = useState<string | null>(null)
  const [chatCollapsed, setChatCollapsed] = useState(true)
  const [chatPanelMounted, setChatPanelMounted] = useState(false)
  const [chatPanelOpen, setChatPanelOpen] = useState(false)
  const [showMetaDialog, setShowMetaDialog] = useState(false)
  const [metaName, setMetaName] = useState(solution.name)
  const [metaDescription, setMetaDescription] = useState(solution.description ?? "")
  const [chatPanelPosition, setChatPanelPosition] = useState<{ x: number; y: number } | null>(null)
  const chatPanelDragRef = useRef<{
    offsetX: number
    offsetY: number
    width: number
    height: number
  } | null>(null)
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
    parts.push("请根据 /workspace/dag-spec.md 中的规范生成 DAG，写入 /workspace/dag.json。")
    setChatCollapsed(false)
    getSocket().send(sessionId, parts.join("\n"))
  }, [sessionId, solution, chatMessages])

  useEffect(() => {
    if (!sessionId) {
      setChatPanelMounted(false)
      setChatPanelOpen(false)
      return
    }
    if (chatCollapsed) {
      setChatPanelOpen(false)
      const timer = window.setTimeout(() => {
        setChatPanelMounted(false)
      }, 220)
      return () => window.clearTimeout(timer)
    }
    setChatPanelMounted(true)
    const raf = window.requestAnimationFrame(() => setChatPanelOpen(true))
    return () => window.cancelAnimationFrame(raf)
  }, [chatCollapsed, sessionId])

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
  const hasDraftDiff = useMemo(() => {
    if (!draftInitialized) return false
    if (!baseDag) return false
    return JSON.stringify(draftDag.steps) !== JSON.stringify(baseDag.steps)
  }, [baseDag, draftDag.steps, draftInitialized])
  const hasUnpublished = hasDraftDiff
  useEffect(() => {
    onUnpublishedChange(hasUnpublished)
    return () => onUnpublishedChange(false)
  }, [hasUnpublished, onUnpublishedChange])

  useEffect(() => {
    setDraftInitialized(false)
  }, [solution.id])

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
    setDraftInitialized(true)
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
    onSuccess: (result) => {
      if (result.ok) {
        toast.success("校验通过")
      }
    },
  })
  const prodAgentListQuery = useQuery({
    queryKey: ["prod-agents", "list", "solution-collab"],
    queryFn: () => prodSolutionApi.listProdAgents(),
    enabled: activeTab === "collab",
  })
  const bindingQuery = useQuery({
    queryKey: ["prod-solution", solution.id, "agent-binding"],
    queryFn: () => prodSolutionApi.getProdSolutionAgentBinding(solution.id),
    enabled: activeTab === "collab",
  })
  const bindMutation = useMutation({
    mutationFn: (prodAgentId: string) => prodSolutionApi.setProdSolutionAgentBinding(solution.id, prodAgentId),
    onSuccess: () => {
      toast.success("已关联智能体")
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", solution.id, "agent-binding"] })
    },
  })
  const clearBindingMutation = useMutation({
    mutationFn: (prodAgentId: string) => prodSolutionApi.removeProdSolutionAgentBinding(solution.id, prodAgentId),
    onSuccess: () => {
      toast.success("已取消关联")
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", solution.id, "agent-binding"] })
    },
  })
  const updateMetaMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.updateProdSolution(solution.id, {
        name: metaName.trim(),
        description: metaDescription.trim() || null,
      }),
    onSuccess: () => {
      setShowMetaDialog(false)
      void queryClient.invalidateQueries({ queryKey: ["prod-solution", "list"] })
    },
  })
  useEffect(() => {
    setMetaName(solution.name)
    setMetaDescription(solution.description ?? "")
  }, [solution.id, solution.name, solution.description])
  const boundAgentIds = useMemo(
    () => new Set((bindingQuery.data ?? []).map((item) => item.prod_agent_id)),
    [bindingQuery.data],
  )
  const suggestedAgents = useMemo(() => {
    const q = agentQuery.trim().toLowerCase()
    return (prodAgentListQuery.data ?? [])
      .filter((agent) => !boundAgentIds.has(agent.id))
      .filter((agent) => {
        if (!q) return true
        return agent.name.toLowerCase().includes(q) || agent.id.toLowerCase().includes(q)
      })
      .slice(0, 8)
  }, [agentQuery, prodAgentListQuery.data, boundAgentIds])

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

  const startDragChatPanel = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const panel = event.currentTarget.closest("[data-ai-chat-panel]") as HTMLDivElement | null
    const rect = panel?.getBoundingClientRect()
    if (!rect) return
    chatPanelDragRef.current = {
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    }

    const onMouseMove = (moveEvent: MouseEvent) => {
      const drag = chatPanelDragRef.current
      if (!drag) return
      const nextX = moveEvent.clientX - drag.offsetX
      const nextY = moveEvent.clientY - drag.offsetY
      const maxX = Math.max(0, window.innerWidth - drag.width)
      const maxY = Math.max(0, window.innerHeight - drag.height)
      setChatPanelPosition({
        x: Math.max(0, Math.min(maxX, nextX)),
        y: Math.max(0, Math.min(maxY, nextY)),
      })
    }

    const onMouseUp = () => {
      chatPanelDragRef.current = null
      window.removeEventListener("mousemove", onMouseMove)
      window.removeEventListener("mouseup", onMouseUp)
    }

    window.addEventListener("mousemove", onMouseMove)
    window.addEventListener("mouseup", onMouseUp)
  }

  return (
    <div className="relative flex h-full flex-col">
      <header className="border-b border-[hsl(var(--border))] px-4 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <div className="text-base font-semibold">{solution.name}</div>
              <button
                type="button"
                className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowMetaDialog(true)}
                title="编辑方案信息"
                aria-label="编辑方案信息"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="inline-flex items-center rounded border border-[hsl(var(--border))] p-0.5 text-xs">
              <button
                type="button"
                className={`rounded px-2 py-1 ${
                  activeTab === "flow"
                    ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))]"
                }`}
                onClick={() => setActiveTab("flow")}
              >
                流程
              </button>
              <button
                type="button"
                className={`rounded px-2 py-1 ${
                  activeTab === "collab"
                    ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))]"
                }`}
                onClick={() => setActiveTab("collab")}
              >
                协作
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {sessionId ? (
              <button
                className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs"
                onClick={() => setChatCollapsed(!chatCollapsed)}
                type="button"
              >
                <MessageSquare className="h-3 w-3" />
                AI
              </button>
            ) : null}
            <button
              className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs"
              onClick={() => setMode((current) => (current === "visual" ? "text" : "visual"))}
              type="button"
            >
              <Rows3 className="h-3 w-3" />
              图形/文本
            </button>
            <button
              className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs"
              onClick={() => setShowHistory((current) => !current)}
              type="button"
            >
              <Clock3 className="h-3 w-3" />
              历史
            </button>
            <button
              className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs"
              disabled={publishMutation.isPending || isPreview}
              onClick={() => {
                publishMutation.reset()
                publishMutation.mutate()
              }}
              type="button"
            >
              <GitBranch className="h-3 w-3" />
              {publishMutation.isPending ? "发布中" : "发布"}
            </button>
            <button
              className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs"
              disabled={validateMutation.isPending || isPreview}
              onClick={() => validateMutation.mutate()}
              type="button"
            >
              <CheckCheck className="h-3 w-3" />
              校验
            </button>
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="relative min-w-0 flex flex-1 flex-col overflow-hidden">
        {activeTab === "flow" ? (
          <>
        {isPreview ? (
          <div className="pointer-events-auto absolute left-3 top-2 z-20 flex items-center gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
            <span>当前在预览 v{selectedVersion}</span>
            <button
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
              onClick={() => setSelectedVersion(null)}
              type="button"
              aria-label="退出预览"
              title="退出预览"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {validateMutation.data && !validateMutation.data.ok ? (
          <div className="mb-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs">
            {`校验失败：${validateMutation.data.errors.map((item) => item.message).join("；")}`}
          </div>
        ) : null}

        {mode === "visual" ? (
          <div className="min-h-0 flex-1 overflow-hidden bg-[hsl(var(--card))]">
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
          <div className="min-h-0 flex flex-1 flex-col">
            <textarea
              className="min-h-0 flex-1 w-full resize-none bg-[hsl(var(--card))] p-3 font-mono text-xs leading-5"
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
        {publishMutation.isError ? (
          <div className="mt-2 text-xs text-red-500">{publishMutation.error.message}</div>
        ) : null}
          </>
        ) : (
          <div className="min-h-0 flex-1 overflow-hidden">
            <div className="flex h-full flex-col bg-[hsl(var(--card))] p-4">
              <div className="text-sm font-medium">智能体关联</div>
              <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                选择一个智能体并绑定到当前方案。
              </div>
              <div className="mt-4 flex max-w-[560px] items-center gap-2">
                <input
                  className="min-w-0 flex-1 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm"
                  placeholder="输入智能体名称或ID筛选并添加"
                  value={agentQuery}
                  onChange={(event) => setAgentQuery(event.target.value)}
                  disabled={prodAgentListQuery.isLoading || bindMutation.isPending}
                />
              </div>
              <div className="mt-2 max-w-[560px] rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                {suggestedAgents.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {suggestedAgents.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        className="rounded border border-[hsl(var(--border))] px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
                        onClick={() => {
                          if (!agent.instantiated) {
                            const go = window.confirm("该智能体尚未实例化，是否继续关联？")
                            if (!go) return
                          }
                          bindMutation.mutate(agent.id)
                        }}
                      >
                        {agent.name}（{agent.id}）
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">无可添加智能体</div>
                )}
              </div>
              {prodAgentListQuery.isError ? (
                <div className="mt-2 text-xs text-red-500">{prodAgentListQuery.error.message}</div>
              ) : null}
              {bindingQuery.isError ? (
                <div className="mt-2 text-xs text-red-500">{bindingQuery.error.message}</div>
              ) : null}
              <div className="mt-3 flex max-w-[560px] flex-wrap gap-2">
                {(bindingQuery.data ?? []).length > 0 ? (
                  (bindingQuery.data ?? []).map((binding) => {
                    const agent = (prodAgentListQuery.data ?? []).find((item) => item.id === binding.prod_agent_id)
                    return (
                      <div
                        key={binding.prod_agent_id}
                        className="inline-flex items-center gap-2 border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1 text-xs"
                      >
                        <span className="max-w-[220px] truncate">{agent?.name ?? binding.prod_agent_id}</span>
                        <button
                          type="button"
                          className="inline-flex h-4 w-4 items-center justify-center border border-[hsl(var(--border))] text-[10px] hover:bg-[hsl(var(--card))]"
                          onClick={() => clearBindingMutation.mutate(binding.prod_agent_id)}
                          aria-label={`移除 ${binding.prod_agent_id}`}
                        >
                          ×
                        </button>
                      </div>
                    )
                  })
                ) : (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">当前未关联智能体</div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      </div>
      <footer className="border-t border-[hsl(var(--border))] px-4 py-2 text-xs text-[hsl(var(--muted-foreground))]">
        当前状态：{solution.status} · 当前版本：{solution.current_dag_version}
      </footer>
      {chatPanelMounted && sessionId ? (
        <section
          data-ai-chat-panel
          className={`fixed bottom-3 right-3 z-30 flex h-[min(72vh,640px)] w-[420px] max-w-[calc(100vw-24px)] flex-col rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 shadow-2xl transition-all duration-200 ease-out ${
            chatPanelOpen
              ? "translate-y-0 scale-100 opacity-100"
              : "translate-y-4 scale-95 opacity-0"
          }`}
          style={chatPanelPosition ? { left: chatPanelPosition.x, top: chatPanelPosition.y } : undefined}
        >
          <div
            className="flex cursor-move items-center justify-between border-b border-[hsl(var(--border))] pb-2 select-none"
            onMouseDown={startDragChatPanel}
            title="按住拖动"
          >
            <span className="text-sm font-medium">AI 辅助</span>
            <button
              type="button"
              className="rounded border px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
              onClick={() => setChatCollapsed(true)}
            >
              ×
            </button>
          </div>
          <div className="mt-2 min-h-0 flex-1 overflow-hidden">
            <CenterPanel />
          </div>
        </section>
      ) : null}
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
                  {selectedVersion === item.version ? (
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
                      恢复此版本
                    </button>
                  ) : null}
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
      {showMetaDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-lg rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">编辑方案信息</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowMetaDialog(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <span className="mb-1 block text-sm">方案名称</span>
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={metaName}
                  onChange={(e) => setMetaName(e.target.value)}
                />
              </div>
              <div>
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={metaDescription}
                  onChange={(e) => setMetaDescription(e.target.value)}
                />
              </div>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm"
                onClick={() => setShowMetaDialog(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={!metaName.trim() || updateMetaMutation.isPending}
                onClick={() => updateMetaMutation.mutate()}
              >
                {updateMetaMutation.isPending ? "保存中..." : "保存"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
