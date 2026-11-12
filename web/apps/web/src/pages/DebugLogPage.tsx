import * as debugLogApi from "@/lib/debug-log-api"
import type {
  CreatePayloadAnnotationRequest,
  PayloadDecisionTrace,
  PayloadDetail,
  PayloadMessage,
  PayloadSummary,
  SessionPayloadAnnotation,
} from "@/lib/debug-log-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, ChevronRight, Copy, Download, Edit2, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { copyToClipboard } from "@/lib/utils"
import { useRoute } from "wouter"

const MESSAGE_TRUNCATE_LIMIT = 32 * 1024
const MESSAGE_EDGE_LENGTH = 4 * 1024

interface SelectionDraft {
  payloadId: string
  anchorText: string
  x: number
  y: number
}

interface AnnotationItem {
  annotation: SessionPayloadAnnotation
}

export function DebugLogPage() {
  const [matched, params] = useRoute("/debug/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  if (!sessionId) {
    return <PanelState label="调试日志地址无效" />
  }

  return <DebugLogView sessionId={sessionId} />
}

function DebugLogView({ sessionId }: { sessionId: string }) {
  const query = useQuery({
    queryKey: ["payload-logs", sessionId],
    queryFn: ({ signal }) => debugLogApi.listPayloads(sessionId, { signal }),
  })
  const annotationsQuery = useQuery({
    queryKey: ["annotations", sessionId],
    queryFn: ({ signal }) => debugLogApi.listAnnotations(sessionId, { signal }),
  })
  const [openPayloadIds, setOpenPayloadIds] = useState<Set<string>>(() => new Set())
  const [pendingAnnotation, setPendingAnnotation] = useState<{ payloadId: string; selection: SelectionDraft } | null>(null)
  const annotations = (annotationsQuery.data ?? []).map((annotation) => ({ annotation }))
  const annotationCount = annotationsQuery.data?.length ?? 0

  function focusAnnotation(item: AnnotationItem) {
    setOpenPayloadIds((current) => new Set(current).add(item.annotation.payload_id))
  }

  return (
    <div className="flex h-screen min-h-0 flex-col bg-[hsl(var(--background))]">
      <div className="flex shrink-0 items-center border-b border-[hsl(var(--border))] px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold text-[hsl(var(--foreground))]">
            Session {sessionId} - 调试日志
          </h1>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            智能体请求 {query.data?.length ?? 0} 个 / 标注 {annotationCount} 条
          </p>
        </div>
        <a
          href={`/history/${sessionId}`}
          className="ml-auto rounded-md border border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
        >
          查看会话历史
        </a>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(320px,30vw)]">
        <main className="min-h-0 overflow-y-auto px-6 py-6">
          <div className="mx-auto flex max-w-4xl flex-col gap-3">
            {query.isLoading ? (
              <PanelState label="加载调试日志中..." />
            ) : query.isError ? (
              <PanelState label="调试日志加载失败" />
            ) : query.data?.length ? (
              query.data.map((payload) => (
                <PayloadCard
                  key={payload.id}
                  sessionId={sessionId}
                  payload={payload}
                  open={openPayloadIds.has(payload.id)}
                  onOpenChange={(open) => {
                    setOpenPayloadIds((current) => {
                      const next = new Set(current)
                      if (open) {
                        next.add(payload.id)
                      } else {
                        next.delete(payload.id)
                      }
                      return next
                    })
                  }}
                  onSelection={(sel) => {
                    if (sel) {
                      setPendingAnnotation({ payloadId: payload.id, selection: sel })
                    } else {
                      setPendingAnnotation(null)
                    }
                  }}
                />
              ))
            ) : (
              <PanelState label="暂无模型请求记录" />
            )}
          </div>
        </main>
        <AnnotationSidebar
          sessionId={sessionId}
          annotations={annotations}
          loading={annotationsQuery.isLoading}
          onFocus={focusAnnotation}
          pendingAnnotation={pendingAnnotation}
          onAnnotationClose={() => setPendingAnnotation(null)}
        />
      </div>
    </div>
  )
}

function PayloadCard({
  sessionId,
  payload,
  open,
  onOpenChange,
  onSelection,
}: {
  sessionId: string
  payload: PayloadSummary
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelection: (selection: SelectionDraft | null) => void
}) {
  const detailQuery = useQuery({
    queryKey: ["payload-log", sessionId, payload.id],
    queryFn: ({ signal }) => debugLogApi.getPayload(sessionId, payload.id, { signal }),
    enabled: open,
  })

  return (
    <section className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-[hsl(var(--muted))]/45"
      >
        <span className="mt-0.5 text-[hsl(var(--muted-foreground))]">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="rounded bg-[hsl(var(--primary))]/10 px-1.5 py-0.5 text-[11px] font-medium text-[hsl(var(--primary))]">
              {payload.loop_name === "root" ? "主智能体" : payload.loop_name}
            </span>
            <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{payload.model}</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))]">
            <span>{formatDate(payload.started_at)}</span>
            <span>{payload.message_count ?? "?"} messages</span>
            <span>{payload.tools_count ?? "?"} tools</span>
            <span
              className={payload.error != null ? "text-[hsl(var(--swf-danger))]" : undefined}
            >
              {payload.error != null ? "失败" : payload.finish_reason || "未完成"}
            </span>
            {payload.dialect ? <span>{payload.dialect}</span> : null}
            {payload.repair_count ? (
              <span className="text-[hsl(var(--swf-warning))]">
                自愈 {payload.repair_count} 处
              </span>
            ) : null}
            {payload.annotation_count > 0 ? <span>{payload.annotation_count} 标注</span> : null}
          </div>
        </div>
      </button>
      {open ? (
        <div className="border-t border-[hsl(var(--border))] p-3">
          {detailQuery.isLoading ? (
            <PanelState label="加载 payload 中..." />
          ) : detailQuery.data ? (
            <PayloadRenderer
              payload={detailQuery.data}
              onSelection={(sel) => {
                if (sel) {
                  onSelection({ ...sel, payloadId: payload.id })
                } else {
                  onSelection(null)
                }
              }}
            />
          ) : (
            <PanelState label="payload 加载失败" />
          )}
        </div>
      ) : null}
    </section>
  )
}

function PayloadRenderer({
  payload,
  onSelection,
}: {
  payload: PayloadDetail
  onSelection: (selection: SelectionDraft | null) => void
}) {
  const messages = payload.request_body.messages ?? []
  const tools = payload.request_body.tools ?? []
  const [copied, setCopied] = useState(false)
  const [showRawRequest, setShowRawRequest] = useState(false)

  async function copyRequestBody() {
    try {
      if (!(await copyToClipboard(JSON.stringify(payload.request_body, null, 2)))) throw new Error("clipboard unavailable")
      setCopied(true)
      toast.success("原始请求 JSON 已复制")
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error("复制失败，请展开原始请求后手动复制")
    }
  }

  function downloadRequestBody() {
    const blob = new Blob([JSON.stringify(payload.request_body, null, 2)], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    const loopName = payload.loop_name.replace(/[^a-zA-Z0-9_-]/g, "-")
    a.download = `${loopName}-request.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="relative flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <PayloadMeta payload={payload} messages={messages} tools={tools} />
        <div className="ml-3 flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void copyRequestBody()}
            className="flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            <Copy size={12} />
            {copied ? "已复制" : "复制 JSON"}
          </button>
          <button
            type="button"
            onClick={downloadRequestBody}
            className="flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            <Download size={12} />
            下载 JSON
          </button>
        </div>
      </div>
      <details
        className="rounded-md border border-[hsl(var(--border))]"
        onToggle={(event) => setShowRawRequest(event.currentTarget.open)}
      >
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-[hsl(var(--foreground))]">
          原始请求 JSON
        </summary>
        {showRawRequest ? (
          <pre className="max-h-[70vh] overflow-auto border-t border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 p-3 font-mono text-xs leading-relaxed text-[hsl(var(--foreground))]">
            {formatJson(payload.request_body)}
          </pre>
        ) : null}
      </details>
      {messages.map((message, index) => (
        <MessageBlock
          key={`${payload.id}-${index}`}
          payloadId={payload.id}
          message={message}
          onSelection={onSelection}
        />
      ))}
      {tools.length ? <ToolsBlock tools={tools} /> : null}
    </div>
  )
}

function PayloadMeta({
  payload,
  messages,
  tools,
}: {
  payload: PayloadDetail
  messages: PayloadMessage[]
  tools: unknown[]
}) {
  const response = payload.response_summary ?? {}
  return (
    <div className="min-w-0 flex-1 space-y-2">
      <div className="grid grid-cols-2 gap-2 rounded-md bg-[hsl(var(--muted))]/35 p-2 text-[11px] text-[hsl(var(--muted-foreground))]">
        <Meta label="model" value={payload.model} />
        <Meta label="agent" value={payload.loop_name === "root" ? "主智能体" : payload.loop_name} />
        <Meta label="url" value={payload.request_url ?? ""} />
        <Meta label="time" value={formatDate(payload.started_at)} />
        <Meta label="messages" value={String(messages.length)} />
        <Meta label="tools" value={String(tools.length)} />
        <Meta label="finish" value={String(response.finish_reason ?? "")} />
        <Meta label="duration" value={payload.duration_ms == null ? "" : `${payload.duration_ms}ms`} />
      </div>
      {payload.error != null ? (
        <div
          role="alert"
          className="rounded-md border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-xs text-[hsl(var(--swf-danger))]"
        >
          <span className="font-medium">请求失败：</span>
          <span className="break-all">{payload.error || "未知错误"}</span>
        </div>
      ) : null}
      <DecisionTraceBlock trace={payload.decision_trace} />
    </div>
  )
}

const MATCHED_BY_LABELS: Record<string, string> = {
  explicit: "管理员指定",
  backend: "后端指纹",
  base_url: "服务地址",
  model: "模型名称",
  fallback: "未识别，用保守默认",
}

function DecisionTraceBlock({ trace }: { trace?: PayloadDecisionTrace | null }) {
  if (!trace) return null
  const repairs = trace.repairs ?? []
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2 rounded-md bg-[hsl(var(--muted))]/35 p-2 text-[11px] text-[hsl(var(--muted-foreground))]">
        <Meta label="方言" value={trace.dialect ?? ""} />
        <Meta
          label="依据"
          value={
            trace.matched_by
              ? `${MATCHED_BY_LABELS[trace.matched_by] ?? trace.matched_by}${
                  trace.evidence ? `（${trace.evidence}）` : ""
                }`
              : ""
          }
        />
        <Meta label="思考格式" value={trace.thinking_request_format ?? ""} />
        <Meta
          label="思考档位"
          value={trace.reasoning_level || (trace.enable_thinking ? "开启" : "关闭")}
        />
        <Meta label="max_tokens 字段" value={trace.max_tokens_field ?? ""} />
        <Meta label="推理回放" value={trace.requires_reasoning_replay ? "需要" : "不需要"} />
      </div>
      {repairs.length ? (
        <div className="rounded-md border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-3 py-2 text-xs text-[hsl(var(--swf-warning))]">
          <div className="font-medium">本次发送前自愈了 {repairs.length} 处：</div>
          <ul className="mt-1 space-y-0.5">
            {repairs.map((repair, index) => (
              <li key={`${repair.kind}-${index}`} className="break-all">
                <span className="font-mono text-[10px]">{repair.kind}</span> — {repair.detail}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <span className="mr-1 font-mono text-[hsl(var(--muted-foreground))]">{label}</span>
      <span className="break-all text-[hsl(var(--foreground))]">{value || "-"}</span>
    </div>
  )
}

function MessageBlock({
  payloadId,
  message,
  onSelection,
}: {
  payloadId: string
  message: PayloadMessage
  onSelection: (selection: SelectionDraft | null) => void
}) {
  const [showFull, setShowFull] = useState(false)
  const text = messageToText(message)
  const visibleText = showFull ? text : truncateMessage(text)
  const isCollapsible = text.length > MESSAGE_TRUNCATE_LIMIT

  function handleMouseUp(event: React.MouseEvent<HTMLDivElement>) {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    const container = event.currentTarget
    if (!container.contains(range.commonAncestorContainer)) return
    const anchorText = selection.toString()
    if (!anchorText.trim()) return
    const rect = range.getBoundingClientRect()
    onSelection({
      payloadId,
      anchorText,
      x: rect.left + rect.width / 2,
      y: rect.top,
    })
  }

  return (
    <section className="rounded-md border border-[hsl(var(--border))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-2 py-1.5">
        <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[11px] font-medium text-[hsl(var(--foreground))]">
          {message.role || "message"}
        </span>
        {message.name ? <span className="font-mono text-[11px] text-[hsl(var(--muted-foreground))]">{message.name}</span> : null}
      </div>
      <div
        data-payload-message
        onMouseUp={handleMouseUp}
        className="select-text overflow-x-auto px-3 py-2"
      >
        <pre className="whitespace-pre-wrap break-words rounded-md bg-[hsl(var(--muted))]/40 p-3 font-mono text-xs leading-relaxed text-[hsl(var(--foreground))]">
          {visibleText}
        </pre>
      </div>
      {isCollapsible ? (
        <div className="flex items-center justify-between gap-2 border-t border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span>
            {showFull
              ? `当前展示完整原文（共 ${text.length} 字符，实际已完整发送给模型）`
              : `前端展示已折叠 ${text.length - MESSAGE_EDGE_LENGTH * 2} 字符，实际请求已完整发送给模型`}
          </span>
          <button
            type="button"
            onClick={() => setShowFull((prev) => !prev)}
            className="shrink-0 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            {showFull ? "收起长消息" : "查看完整"}
          </button>
        </div>
      ) : null}
      {message.tool_calls?.length ? <ToolCallsBlock toolCalls={message.tool_calls} /> : null}
    </section>
  )
}

function AnnotationEditor({
  sessionId,
  payloadId,
  selection,
  onClose,
}: {
  sessionId: string
  payloadId: string
  selection: SelectionDraft
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [comment, setComment] = useState("")
  const mutation = useMutation({
    mutationFn: (request: CreatePayloadAnnotationRequest) =>
      debugLogApi.createPayloadAnnotation(payloadId, request),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["payload-log", sessionId, payloadId] })
      void queryClient.invalidateQueries({ queryKey: ["payload-logs", sessionId] })
      void queryClient.invalidateQueries({ queryKey: ["annotations", sessionId] })
      onClose()
    },
    onError: () => toast.error("标注保存失败"),
  })

  return (
    <div className="mb-4 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
        <Plus size={14} />
        新建标注
      </div>
      <div className="mb-2 max-h-24 overflow-y-auto rounded-md bg-[hsl(var(--muted))]/50 px-2 py-1.5 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
        {truncatePlain(selection.anchorText, 200)}
      </div>
      <textarea
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        placeholder="输入标注内容..."
        className="min-h-20 w-full resize-y rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
          取消
        </button>
        <button
          type="button"
          disabled={!comment.trim() || mutation.isPending}
          onClick={() =>
            mutation.mutate({
              anchor_text: selection.anchorText,
              comment: comment.trim(),
            })
          }
          className="rounded-md bg-[hsl(var(--primary))] px-2 py-1 text-xs text-[hsl(var(--primary-foreground))] disabled:opacity-60"
        >
          保存
        </button>
      </div>
    </div>
  )
}

function AnnotationSidebar({
  sessionId,
  annotations,
  loading,
  onFocus,
  pendingAnnotation,
  onAnnotationClose,
}: {
  sessionId: string
  annotations: AnnotationItem[]
  loading: boolean
  onFocus: (item: AnnotationItem) => void
  pendingAnnotation: { payloadId: string; selection: SelectionDraft } | null
  onAnnotationClose: () => void
}) {
  return (
    <aside className="min-h-0 overflow-y-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20 px-4 py-6">
      {pendingAnnotation ? (
        <AnnotationEditor
          sessionId={sessionId}
          payloadId={pendingAnnotation.payloadId}
          selection={pendingAnnotation.selection}
          onClose={onAnnotationClose}
        />
      ) : null}
      <div className="mb-3 text-sm font-medium text-[hsl(var(--foreground))]">全部标注</div>
      {loading ? (
        <PanelState label="加载标注中..." />
      ) : annotations.length ? (
        <div className="flex flex-col gap-3">
          {annotations.map((item) => (
            <AnnotationCard
              key={item.annotation.id}
              sessionId={sessionId}
              item={item}
              onFocus={() => onFocus(item)}
            />
          ))}
        </div>
      ) : (
        <PanelState label="暂无标注" />
      )}
    </aside>
  )
}

function AnnotationCard({
  sessionId,
  item,
  onFocus,
}: {
  sessionId: string
  item: AnnotationItem
  onFocus: () => void
}) {
  const queryClient = useQueryClient()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const { annotation } = item
  const updateMutation = useMutation({
    mutationFn: ({ id, comment }: { id: string; comment: string }) =>
      debugLogApi.updatePayloadAnnotation(annotation.payload_id, id, comment),
    onSuccess: () => {
      setEditingId(null)
      void queryClient.invalidateQueries({ queryKey: ["annotations", sessionId] })
      void queryClient.invalidateQueries({
        queryKey: ["payload-log", sessionId, annotation.payload_id],
      })
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => debugLogApi.deletePayloadAnnotation(annotation.payload_id, id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["annotations", sessionId] })
      void queryClient.invalidateQueries({
        queryKey: ["payload-log", sessionId, annotation.payload_id],
      })
      void queryClient.invalidateQueries({ queryKey: ["payload-logs", sessionId] })
    },
  })

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs">
      {editingId === annotation.id ? (
        <div className="flex flex-col gap-2">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="min-h-20 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))]"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setEditingId(null)}>取消</button>
            <button
              type="button"
              onClick={() => updateMutation.mutate({ id: annotation.id, comment: draft.trim() })}
            >
              保存
            </button>
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="block w-full text-left" onClick={onFocus}>
            <div className="mb-2 rounded-md bg-[hsl(var(--muted))] px-2 py-1.5 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
              #{annotation.payload_seq} {truncatePlain(annotation.anchor_text, 80)}
            </div>
            <p className="mb-3 whitespace-pre-wrap text-[13px] leading-5 text-[hsl(var(--foreground))]">
              {annotation.comment}
            </p>
          </button>
          <div className="flex items-center justify-between gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
            <span>{formatDate(annotation.created_at)}</span>
            <div className="flex shrink-0 gap-1">
              <button
                type="button"
                className="rounded p-1 hover:bg-[hsl(var(--muted))]"
                aria-label="编辑标注"
                onClick={() => {
                  setEditingId(annotation.id)
                  setDraft(annotation.comment)
                }}
              >
                <Edit2 size={12} />
              </button>
              <button
                type="button"
                className="rounded p-1 hover:bg-[hsl(var(--muted))]"
                aria-label="删除标注"
                onClick={() => {
                  deleteMutation.mutate(annotation.id)
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function ToolCallsBlock({ toolCalls }: { toolCalls: NonNullable<PayloadMessage["tool_calls"]> }) {
  return (
    <div className="border-t border-[hsl(var(--border))] px-3 py-2">
      <div className="mb-1 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">tool calls</div>
      {toolCalls.map((call, index) => (
        <pre key={call.id ?? index} className="mb-2 overflow-x-auto rounded-md bg-[hsl(var(--muted))] p-2 text-[11px]">
          {formatJson({
            name: call.function?.name,
            arguments: parseJsonMaybe(call.function?.arguments),
          })}
        </pre>
      ))}
    </div>
  )
}

function ToolsBlock({ tools }: { tools: unknown[] }) {
  const [open, setOpen] = useState(false)
  return (
    <section className="rounded-md border border-[hsl(var(--border))]">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[hsl(var(--foreground))]"
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        Tools schema ({tools.length})
      </button>
      {open ? <pre className="overflow-x-auto border-t border-[hsl(var(--border))] p-3 text-[11px]">{formatJson(tools)}</pre> : null}
    </section>
  )
}

function messageToText(message: PayloadMessage): string {
  const content = message.content
  if (typeof content === "string") return content
  return formatJson(content)
}

function truncateMessage(text: string): string {
  if (text.length <= MESSAGE_TRUNCATE_LIMIT) return text
  return `${text.slice(0, MESSAGE_EDGE_LENGTH)}\n\n...[前端展示已折叠 ${text.length - MESSAGE_EDGE_LENGTH * 2} 字符，实际已完整发送给模型]...\n\n${text.slice(-MESSAGE_EDGE_LENGTH)}`
}

function truncatePlain(text: string, limit: number): string {
  const plain = text.replace(/\s+/g, " ").trim()
  if (plain.length <= limit) return plain
  return `${plain.slice(0, limit)}...`
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function parseJsonMaybe(value: string | undefined): unknown {
  if (!value) return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

function PanelState({ label }: { label: string }) {
  return (
    <div className="flex min-h-32 items-center justify-center px-4 text-sm text-[hsl(var(--muted-foreground))]">
      {label}
    </div>
  )
}
