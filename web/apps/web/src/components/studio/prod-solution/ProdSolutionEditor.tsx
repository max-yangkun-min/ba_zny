import {
  type ArchitecturePayload,
  type ArchitectureVersion,
  type DagPayload,
  type DagVersion,
  type ProdSolution,
  prodSolutionApi,
  sessionsApi,
} from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckCheck, Clock3, GitBranch, Pencil, Rows3, Undo2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { FloatingAgentChat } from "../../common/FloatingAgentChat"
import { SegmentedTabs } from "../SegmentedTabs"
import { ArchitectureFlowEditor } from "./ArchitectureFlowEditor"
import {
  ARCHITECTURE_SPEC_CONTENT,
  DAG_SPEC_CONTENT,
  type EditorMode,
  type EditorTab,
  parseArchitectureText,
  parseDagText,
  prettyJson,
  readStoredAssistantOpen,
  validateDagForPublish,
  writeStoredAssistantOpen,
} from "./prod-solution-utils"
import { SimpleDagFlowEditor } from "./SimpleDagFlowEditor"
import { SolutionHistoryPanel } from "./SolutionHistoryPanel"
import { SolutionMetaDialog } from "./SolutionMetaDialog"

const EDITOR_TABS: ReadonlyArray<{ value: EditorTab; label: string }> = [
  { value: "flow", label: "流程" },
  { value: "architecture", label: "架构" },
]

export function ProdSolutionEditor({
  solution,
  onUnpublishedChange,
}: {
  solution: ProdSolution
  onUnpublishedChange: (value: boolean) => void
}) {
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<EditorTab>("flow")
  const [mode, setMode] = useState<EditorMode>("visual")
  const [showHistory, setShowHistory] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [draftDag, setDraftDag] = useState<DagPayload>({ steps: [], viewport: { x: 0, y: 0, zoom: 1 } })
  const [draftArchitecture, setDraftArchitecture] = useState<ArchitecturePayload>({
    nodes: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  })
  const [draftInitialized, setDraftInitialized] = useState(false)
  const [architectureDraftInitialized, setArchitectureDraftInitialized] = useState(false)
  const [draftText, setDraftText] = useState("")
  const [architectureText, setArchitectureText] = useState("")
  const [textError, setTextError] = useState<string | null>(null)
  const [architectureTextError, setArchitectureTextError] = useState<string | null>(null)
  const [showMetaDialog, setShowMetaDialog] = useState(false)
  const [metaName, setMetaName] = useState(solution.name)
  const [metaDescription, setMetaDescription] = useState(solution.description ?? "")
  const sessionId = solution.flow_session_id ?? solution.session_id ?? null
  const architectureSessionId = solution.architecture_session_id ?? null
  const flowAssistantOpenKey = `blade:prod-solution:${solution.id}:flow-ai-open`
  const architectureAssistantOpenKey = `blade:prod-solution:${solution.id}:architecture-ai-open`
  const flowAssistantDefaultOpen = readStoredAssistantOpen(flowAssistantOpenKey)
    ?? Boolean(solution.flow_ai_assist ?? solution.ai_assist)
  const architectureAssistantDefaultOpen = readStoredAssistantOpen(architectureAssistantOpenKey)
    ?? Boolean(solution.architecture_ai_assist)
  const specWrittenSessionRef = useRef<string | null>(null)
  const architectureSpecWrittenSessionRef = useRef<string | null>(null)
  const prevDagFileRef = useRef<string | null>(null)
  const prevArchitectureFileRef = useRef<string | null>(null)
  const lastUserEditRef = useRef(0)
  const lastArchitectureUserEditRef = useRef(0)
  const prevSolutionIdRef = useRef(solution.id)
  const prevActiveTabRef = useRef(activeTab)

  // 写入 dag-spec.md 到工作区
  useEffect(() => {
    if (!sessionId || specWrittenSessionRef.current === sessionId) return
    specWrittenSessionRef.current = sessionId
    void sessionsApi.writeFile(sessionId, "dag-spec.md", DAG_SPEC_CONTENT)
  }, [sessionId])

  useEffect(() => {
    if (!architectureSessionId || architectureSpecWrittenSessionRef.current === architectureSessionId) return
    architectureSpecWrittenSessionRef.current = architectureSessionId
    void sessionsApi.writeFile(architectureSessionId, "architecture-spec.md", ARCHITECTURE_SPEC_CONTENT)
  }, [architectureSessionId])

  const aiInitialPrompt = useMemo(() => {
    const parts = [`请为方案「${solution.name}」设计流程。`]
    if (solution.description) parts.push(`描述：${solution.description}`)
    const workspaceRoot = sessionId ? `/root/智能助手工作空间/${sessionId}` : "."
    parts.push(`请根据 ${workspaceRoot}/dag-spec.md 中的规范生成 DAG，写入 ${workspaceRoot}/dag.json。`)
    return parts.join("\n")
  }, [sessionId, solution.description, solution.name])

  const architectureAiInitialPrompt = useMemo(() => {
    const parts = [`请为方案「${solution.name}」设计组织架构。`]
    if (solution.description) parts.push(`描述：${solution.description}`)
    const workspaceRoot = architectureSessionId ? `/root/智能助手工作空间/${architectureSessionId}` : "."
    parts.push(`请根据 ${workspaceRoot}/architecture-spec.md 中的规范生成架构，写入 ${workspaceRoot}/architecture.json。`)
    return parts.join("\n")
  }, [architectureSessionId, solution.description, solution.name])

  // 轮询读取工作区 dag.json → 同步到编辑器（与 factory 的 topics-list.json 同步机制一致）
  const syncDagFromFile = useCallback((content: string) => {
    const parsed = JSON.parse(content)
    if (!Array.isArray(parsed)) return
    // 用户刚编辑过 5 秒内不从文件同步，避免覆盖用户修改
    if (Date.now() - lastUserEditRef.current < 5000) return
    const key = JSON.stringify(parsed)
    if (key === prevDagFileRef.current) return
    prevDagFileRef.current = key
    setDraftDag({ steps: parsed as DagPayload["steps"], viewport: { x: 0, y: 0, zoom: 1 } })
    setDraftText(prettyJson(parsed))
  }, [])
  const aiWatchFiles = useMemo(() => [
    {
      path: "dag.json",
      enabled: !!sessionId,
      intervalMs: 3000,
      onChange: syncDagFromFile,
    },
  ], [sessionId, syncDagFromFile])

  const syncArchitectureFromFile = useCallback((content: string) => {
    const parsed = parseArchitectureText(content)
    if (Date.now() - lastArchitectureUserEditRef.current < 5000) return
    const key = JSON.stringify(parsed)
    if (key === prevArchitectureFileRef.current) return
    prevArchitectureFileRef.current = key
    setDraftArchitecture(parsed)
    setArchitectureText(prettyJson(parsed))
  }, [])
  const architectureAiWatchFiles = useMemo(() => [
    {
      path: "architecture.json",
      enabled: !!architectureSessionId,
      intervalMs: 3000,
      onChange: syncArchitectureFromFile,
    },
  ], [architectureSessionId, syncArchitectureFromFile])

  const dagQuery = useQuery({
    queryKey: queryKeys.prodSolutions.dag(solution.id),
    queryFn: () => prodSolutionApi.getCurrentDag(solution.id),
  })

  const versionsQuery = useQuery({
    queryKey: queryKeys.prodSolutions.dagVersions(solution.id),
    queryFn: () => prodSolutionApi.listDagVersions(solution.id),
  })

  const versionPreviewQuery = useQuery({
    enabled: selectedVersion !== null,
    queryKey: queryKeys.prodSolutions.dagVersion(solution.id, selectedVersion),
    queryFn: () => prodSolutionApi.getDagVersion(solution.id, selectedVersion as number),
  })

  const architectureQuery = useQuery({
    queryKey: queryKeys.prodSolutions.architecture(solution.id),
    queryFn: () => prodSolutionApi.getCurrentArchitecture(solution.id),
  })

  const architectureVersionsQuery = useQuery({
    queryKey: queryKeys.prodSolutions.architectureVersions(solution.id),
    queryFn: () => prodSolutionApi.listArchitectureVersions(solution.id),
  })

  const architectureVersionPreviewQuery = useQuery({
    enabled: selectedVersion !== null && activeTab === "architecture",
    queryKey: queryKeys.prodSolutions.architectureVersion(solution.id, selectedVersion),
    queryFn: () => prodSolutionApi.getArchitectureVersion(solution.id, selectedVersion as number),
  })

  const baseDag = dagQuery.data
  const previewDag = versionPreviewQuery.data
  const effectiveDag: DagVersion | undefined = previewDag ?? baseDag
  const baseArchitecture = architectureQuery.data
  const previewArchitecture = architectureVersionPreviewQuery.data
  const effectiveArchitecture: ArchitectureVersion | undefined = previewArchitecture ?? baseArchitecture
  const isPreview = selectedVersion !== null
  const flowSyncKey = isPreview
    ? `preview:${selectedVersion ?? "none"}`
    : `draft:${baseDag?.version ?? 0}`
  const hasDraftDiff = useMemo(() => {
    if (!draftInitialized) return false
    if (!baseDag) return false
    return JSON.stringify(draftDag.steps) !== JSON.stringify(baseDag.steps)
  }, [baseDag, draftDag.steps, draftInitialized])
  const hasArchitectureDraftDiff = useMemo(() => {
    if (!architectureDraftInitialized) return false
    if (!baseArchitecture) return false
    return JSON.stringify({
      nodes: draftArchitecture.nodes,
    }) !== JSON.stringify({
      nodes: baseArchitecture.nodes,
    })
  }, [architectureDraftInitialized, baseArchitecture, draftArchitecture.nodes])
  const hasUnpublished = hasDraftDiff || hasArchitectureDraftDiff
  useEffect(() => {
    onUnpublishedChange(hasUnpublished)
    return () => onUnpublishedChange(false)
  }, [hasUnpublished, onUnpublishedChange])

  useEffect(() => {
    if (prevSolutionIdRef.current === solution.id) return
    prevSolutionIdRef.current = solution.id
    setDraftInitialized(false)
    setArchitectureDraftInitialized(false)
    setSelectedVersion(null)
  }, [solution.id])

  useEffect(() => {
    if (prevActiveTabRef.current === activeTab) return
    prevActiveTabRef.current = activeTab
    setSelectedVersion(null)
  }, [activeTab])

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

  useEffect(() => {
    if (!baseArchitecture || selectedVersion !== null) {
      return
    }
    const nextArchitecture: ArchitecturePayload = {
      nodes: baseArchitecture.nodes,
      viewport: baseArchitecture.viewport ?? { x: 0, y: 0, zoom: 1 },
    }
    setDraftArchitecture(nextArchitecture)
    setArchitectureText(prettyJson(nextArchitecture))
    prevArchitectureFileRef.current = JSON.stringify(nextArchitecture)
    setArchitectureTextError(null)
    setArchitectureDraftInitialized(true)
  }, [baseArchitecture, selectedVersion])

  const handleDagChange = useCallback((nextDag: DagPayload) => {
    setDraftDag(nextDag)
    setDraftText(prettyJson(nextDag.steps))
    prevDagFileRef.current = JSON.stringify(nextDag.steps)
    lastUserEditRef.current = Date.now()
  }, [])

  const handleArchitectureChange = useCallback((nextArchitecture: ArchitecturePayload) => {
    setDraftArchitecture(nextArchitecture)
    setArchitectureText(prettyJson(nextArchitecture))
    prevArchitectureFileRef.current = JSON.stringify(nextArchitecture)
    lastArchitectureUserEditRef.current = Date.now()
  }, [])


  const publishMutation = useMutation<DagVersion | ArchitectureVersion, Error>({
    mutationFn: () => {
      if (activeTab === "architecture") {
        return prodSolutionApi.publishArchitecture(solution.id, {
          architecture: draftArchitecture,
          message: "发布架构",
        })
      }
      const error = validateDagForPublish(draftDag.steps)
      if (error) throw new Error(error)
      return prodSolutionApi.publishDag(solution.id, { dag: draftDag, message: "发布流程" })
    },
    onSuccess: () => {
      setSelectedVersion(null)
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.dag(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.dagVersions(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.architecture(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.architectureVersions(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.list })
    },
  })

  const deleteVersionMutation = useMutation({
    mutationFn: (version: number) => (
      activeTab === "architecture"
        ? prodSolutionApi.deleteArchitectureVersion(solution.id, version)
        : prodSolutionApi.deleteVersion(solution.id, version)
    ),
    onSuccess: () => {
      setSelectedVersion(null)
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.dag(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.dagVersions(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.architecture(solution.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.architectureVersions(solution.id) })
    },
  })

  const validateMutation = useMutation({
    mutationFn: async () => (
      activeTab === "architecture"
        ? prodSolutionApi.validateArchitecture(solution.id, draftArchitecture)
        : prodSolutionApi.validateDag(solution.id, draftDag)
    ),
    onSuccess: (result) => {
      if (result.ok) {
        toast.success("校验通过")
      }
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.list })
    },
  })
  useEffect(() => {
    setMetaName(solution.name)
    setMetaDescription(solution.description ?? "")
  }, [solution.name, solution.description])
  const restoreVersion = (version: number) => {
    const preview = queryClient.getQueryData<DagVersion>(
      queryKeys.prodSolutions.dagVersion(solution.id, version),
    )
    const architecturePreview = queryClient.getQueryData<ArchitectureVersion>(
      queryKeys.prodSolutions.architectureVersion(solution.id, version),
    )
    if (activeTab === "architecture" && architecturePreview) {
      setDraftArchitecture({
        nodes: architecturePreview.nodes,
        viewport: architecturePreview.viewport,
      })
      setArchitectureText(prettyJson({
        nodes: architecturePreview.nodes,
        viewport: architecturePreview.viewport,
      }))
    } else if (activeTab === "architecture") {
      prodSolutionApi.getArchitectureVersion(solution.id, version).then((v) => {
        setDraftArchitecture({ nodes: v.nodes, viewport: v.viewport })
        setArchitectureText(prettyJson({ nodes: v.nodes, viewport: v.viewport }))
      })
    } else if (preview) {
      setDraftDag({ steps: preview.steps, viewport: preview.viewport })
      setDraftText(prettyJson(preview.steps))
    } else {
      prodSolutionApi.getDagVersion(solution.id, version).then((v) => {
        setDraftDag({ steps: v.steps, viewport: v.viewport })
        setDraftText(prettyJson(v.steps))
      })
    }
    setSelectedVersion(null)
  }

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

  const applyTextToArchitecture = () => {
    try {
      const next = parseArchitectureText(architectureText)
      setDraftArchitecture(next)
      setArchitectureTextError(null)
      lastArchitectureUserEditRef.current = Date.now()
    } catch (error) {
      const message = error instanceof Error ? error.message : "文本解析失败"
      setArchitectureTextError(message)
    }
  }

  return (
    <div className="relative flex h-full flex-col">
      <header className="border-b border-border px-4 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <div className="text-base font-semibold">{solution.name}</div>
              <button
                type="button"
                className="inline-flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:bg-muted"
                onClick={() => setShowMetaDialog(true)}
                title="编辑方案信息"
                aria-label="编辑方案信息"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </div>
            <SegmentedTabs
              aria-label="编辑内容"
              value={activeTab}
              onValueChange={setActiveTab}
              items={EDITOR_TABS}
            />
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="relative min-w-0 flex flex-1 flex-col overflow-hidden">
          <div className="pointer-events-auto absolute right-3 top-3 z-20 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/95 p-1.5 shadow-sm">
            <button
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-muted"
              onClick={() => setMode((current) => (current === "visual" ? "text" : "visual"))}
              type="button"
            >
              <Rows3 className="h-3 w-3" />
              图形/文本
            </button>
            <button
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-muted"
              onClick={() => setShowHistory((current) => !current)}
              type="button"
            >
              <Clock3 className="h-3 w-3" />
              历史
            </button>
            <button
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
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
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
              disabled={validateMutation.isPending || isPreview}
              onClick={() => validateMutation.mutate()}
              type="button"
            >
              <CheckCheck className="h-3 w-3" />
              校验
            </button>
          </div>
          {activeTab === "flow" ? (
            <>
          {isPreview ? (
            <div className="pointer-events-auto absolute left-3 top-2 z-20 flex items-center gap-2 rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground">
              <span>当前在预览 v{selectedVersion}</span>
              <button
                className="inline-flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:bg-muted"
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
            <div className="mb-3 rounded-lg border border-border bg-card px-3 py-2 text-xs">
              {`校验失败：${validateMutation.data.errors.map((item) => item.message).join("；")}`}
            </div>
          ) : null}

          {mode === "visual" ? (
            <div className="min-h-0 flex-1 overflow-hidden bg-card">
              {!effectiveDag ? (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">加载中...</div>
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
                className="min-h-0 flex-1 w-full resize-none bg-card p-3 font-mono text-xs leading-5"
                onChange={(event) => setDraftText(event.target.value)}
                value={draftText}
              />
              <div className="mt-2 flex items-center gap-2">
                <button
                  className="rounded-lg border border-border px-3 py-1.5 text-sm"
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
            <>
              {isPreview ? (
                <div className="pointer-events-auto absolute left-3 top-2 z-20 flex items-center gap-2 rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground">
                  <span>当前在预览 v{selectedVersion}</span>
                  <button
                    className="inline-flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:bg-muted"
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
                <div className="mb-3 rounded-lg border border-border bg-card px-3 py-2 text-xs">
                  {`校验失败：${validateMutation.data.errors.map((item) => item.message).join("；")}`}
                </div>
              ) : null}
              {mode === "visual" ? (
                <div className="min-h-0 flex-1 overflow-hidden bg-card">
                  {!effectiveArchitecture ? (
                    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">加载中...</div>
                  ) : (
                    <ArchitectureFlowEditor
                      key={isPreview ? `architecture-preview:${selectedVersion ?? "none"}` : `architecture:${baseArchitecture?.version ?? 0}`}
                      architecture={{
                        nodes: isPreview
                          ? effectiveArchitecture.nodes
                          : (draftArchitecture.nodes.length > 0 ? draftArchitecture.nodes : effectiveArchitecture.nodes),
                        viewport: effectiveArchitecture.viewport,
                      }}
                      editable={!isPreview}
                      onChange={handleArchitectureChange}
                    />
                  )}
                </div>
              ) : (
                <div className="min-h-0 flex flex-1 flex-col pt-12">
                  <textarea
                    className="min-h-0 flex-1 w-full resize-none bg-card p-3 font-mono text-xs leading-5"
                    onChange={(event) => setArchitectureText(event.target.value)}
                    value={architectureText}
                  />
                  <div className="mt-2 flex items-center gap-2 px-3 pb-3">
                    <button
                      className="rounded-lg border border-border px-3 py-1.5 text-sm"
                      disabled={isPreview}
                      onClick={applyTextToArchitecture}
                      type="button"
                    >
                      应用文本到画布
                    </button>
                    {architectureTextError ? <span className="text-xs text-red-500">{architectureTextError}</span> : null}
                  </div>
                </div>
              )}
              {publishMutation.isError ? (
                <div className="mt-2 text-xs text-red-500">{publishMutation.error.message}</div>
              ) : null}
            </>
          )}
        </div>

      </div>
      <footer className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
        当前状态：{solution.status} · 当前版本：
        {activeTab === "architecture"
          ? (solution.current_architecture_version ?? baseArchitecture?.version ?? 1)
          : solution.current_dag_version}
      </footer>
      {activeTab === "flow" && sessionId ? (
        <FloatingAgentChat
          key={`${solution.id}:flow`}
          sessionId={sessionId}
          sessionKey={`prod-solution:${solution.id}:ai-assist`}
          intent={solution.name || "AI"}
          title="AI 辅助"
          defaultOpen={flowAssistantDefaultOpen}
          createOn="mount"
          showResetButton={false}
          onOpenChange={(open) => writeStoredAssistantOpen(flowAssistantOpenKey, open)}
          initialPrompt={(solution.flow_ai_assist ?? solution.ai_assist) ? aiInitialPrompt : undefined}
          initialPromptKey={`prod-solution:${solution.id}:dag-kickoff`}
          watchFiles={aiWatchFiles}
        />
      ) : null}
      {activeTab === "architecture" && architectureSessionId ? (
        <FloatingAgentChat
          key={`${solution.id}:architecture`}
          sessionId={architectureSessionId}
          sessionKey={`prod-solution:${solution.id}:architecture-ai-assist`}
          intent={`${solution.name} 架构`}
          title="架构 AI 辅助"
          defaultOpen={architectureAssistantDefaultOpen}
          createOn="mount"
          showResetButton={false}
          onOpenChange={(open) => writeStoredAssistantOpen(architectureAssistantOpenKey, open)}
          initialPrompt={solution.architecture_ai_assist ? architectureAiInitialPrompt : undefined}
          initialPromptKey={`prod-solution:${solution.id}:architecture-kickoff`}
          watchFiles={architectureAiWatchFiles}
        />
      ) : null}
      {showHistory ? (
        <SolutionHistoryPanel
          items={(activeTab === "architecture" ? architectureVersionsQuery.data : versionsQuery.data) ?? []}
          selectedVersion={selectedVersion}
          onSelect={setSelectedVersion}
          onRestore={restoreVersion}
          onDelete={(version) => deleteVersionMutation.mutate(version)}
          onClose={() => setShowHistory(false)}
        />
      ) : null}
      <SolutionMetaDialog
        open={showMetaDialog}
        onOpenChange={setShowMetaDialog}
        name={metaName}
        description={metaDescription}
        onNameChange={setMetaName}
        onDescriptionChange={setMetaDescription}
        saving={updateMetaMutation.isPending}
        onSave={() => updateMetaMutation.mutate()}
      />
    </div>
  )
}
