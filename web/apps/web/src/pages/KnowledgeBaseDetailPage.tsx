import { useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  BookOpen,
  FileText,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react"
import { toast } from "sonner"
import { Link, useLocation, useParams } from "wouter"
import { knowledgeApi } from "@/agent/api/registry"
import type { KnowledgeBaseDocument } from "@/agent/schemas/knowledge-base"
import { cn } from "@/lib/utils"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 知识库详情页：对齐 bh 详情页的日常管理闭环——文档列表/状态、上传（按钮+
 * 拖拽）、单文档重建索引、删除文档，常驻"去提问"。
 * 注意 bh 的 POST /kb/{id}/refresh 是"从网盘来源刷新"不是全库重建索引——
 * 网盘导入没搬进来之前这里不提供该按钮。切片查看、分享、审核留能力中心。
 */
export function KnowledgeBaseDetailPage() {
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      // 窄屏传实时 sidebarMode 的理由同 KnowledgeBasesPage。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
        <div className="mx-auto max-w-5xl px-8 py-8">
          <KnowledgeBaseDetailContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

function formatSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || bytes < 0) return "-"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function docName(doc: KnowledgeBaseDocument): string {
  return doc.title?.trim() || doc.path?.split("/").filter(Boolean).at(-1) || `文档 ${doc.id}`
}

const DOC_STATUS: Record<string, { label: string; className: string }> = {
  ready: {
    label: "已索引",
    className:
      "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.3)]",
  },
  failed: {
    label: "索引失败",
    className:
      "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))] ring-[hsl(var(--swf-danger)/0.3)]",
  },
  error: {
    label: "索引失败",
    className:
      "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))] ring-[hsl(var(--swf-danger)/0.3)]",
  },
}

function docStatus(doc: KnowledgeBaseDocument) {
  const status = (doc.status ?? "").toLowerCase()
  return (
    DOC_STATUS[status] ?? {
      label: "处理中",
      className:
        "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
    }
  )
}

export function KnowledgeBaseDetailContent() {
  const params = useParams<{ id: string }>()
  const kbId = Number(params.id)
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  // 上传/重建入队后 hub 可能短暂仍返回旧的全 ready 列表，只看文档状态会把
  // 轮询提前关掉、页面永远停在旧数据——入队后强制多轮询一个窗口兜住。
  const pollUntilRef = useRef(0)
  const [dragOver, setDragOver] = useState(false)
  const [confirmingDocId, setConfirmingDocId] = useState<number | null>(null)

  const validId = Number.isInteger(kbId) && kbId > 0
  const docsQuery = useQuery({
    queryKey: ["registry", "kb-docs", kbId],
    queryFn: () => knowledgeApi.listDocuments(kbId),
    enabled: validId,
    // 有文档在索引中时轮询，全部到达终态后停下。
    refetchInterval: (query) =>
      Date.now() < pollUntilRef.current ||
      (query.state.data ?? []).some(
        (doc) => !["ready", "failed", "error"].includes((doc.status ?? "").toLowerCase()),
      )
        ? 5_000
        : false,
  })
  const indexing = (docsQuery.data ?? []).some(
    (doc) => !["ready", "failed", "error"].includes((doc.status ?? "").toLowerCase()),
  )
  const kbQuery = useQuery({
    queryKey: ["registry", "kb-detail", kbId],
    queryFn: () => knowledgeApi.get(kbId),
    enabled: validId,
    // 文档在索引中时库头的 ready_count 也在变，跟着文档表一起轮询；
    // 小文件可能在两次轮询之间从旧的全 ready 直接跳到新的全 ready
    // （indexing 始终为 false），强制轮询窗口也要覆盖这里。
    refetchInterval: () => (indexing || Date.now() < pollUntilRef.current ? 5_000 : false),
  })

  const invalidateAll = () => {
    pollUntilRef.current = Date.now() + 30_000
    void queryClient.invalidateQueries({ queryKey: ["registry", "kb-detail", kbId] })
    void queryClient.invalidateQueries({ queryKey: ["registry", "kb-docs", kbId] })
    void queryClient.invalidateQueries({ queryKey: ["registry", "knowledge-bases"] })
  }

  const uploadMutation = useMutation({
    mutationFn: (files: File[]) => knowledgeApi.upload(kbId, files),
    onSuccess: (docs) => {
      toast.success(`已上传 ${docs.length} 个文档，索引进行中`)
      invalidateAll()
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "上传失败，请稍后重试"),
  })
  const refreshDocMutation = useMutation({
    mutationFn: (docId: number) => knowledgeApi.refreshDocument(kbId, docId),
    onSuccess: () => {
      toast.success("已加入重建索引队列")
      invalidateAll()
    },
    onError: () => toast.error("重建索引失败，请稍后重试"),
  })
  const deleteDocMutation = useMutation({
    mutationFn: (docId: number) => knowledgeApi.deleteDocument(kbId, docId),
    onSuccess: () => {
      setConfirmingDocId(null)
      toast.success("文档已删除")
      invalidateAll()
    },
    onError: () => toast.error("删除失败，请稍后重试"),
  })

  const onPickFiles = (list: FileList | null) => {
    const files = Array.from(list ?? [])
    if (files.length > 0) uploadMutation.mutate(files)
  }

  const kb = kbQuery.data
  const docs = useMemo(() => docsQuery.data ?? [], [docsQuery.data])
  const busy = uploadMutation.isPending
  // installed=true 表示这是别人上架、自己安装的库（bh 语义：自己的库该字段
  // 恒 false）——安装是收藏不是所有权，写操作会被 hub 拒绝，这里直接只读。
  // kb 未加载完按只读处理，避免控件先闪出来再消失。
  const canEdit = kb ? kb.installed !== true : false

  if (!validId || (kbQuery.isError && !kb)) {
    return (
      <div className="space-y-3 text-sm text-[hsl(var(--muted-foreground))]">
        <p>知识库不存在或暂时无法读取</p>
        <Link href="/knowledge" className="inline-flex items-center gap-1 text-[hsl(var(--foreground))] underline-offset-2 hover:underline">
          <ArrowLeft size={14} aria-hidden="true" />
          返回知识库列表
        </Link>
      </div>
    )
  }

  return (
    <div
      className="space-y-6"
      onDragOver={(event) => {
        event.preventDefault()
        if (canEdit && !busy) setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragOver(false)
        if (canEdit && !busy) onPickFiles(event.dataTransfer?.files ?? null)
      }}
    >
      <div className="flex flex-wrap items-start gap-3 sm:gap-4">
        <Link
          href="/knowledge"
          aria-label="返回知识库列表"
          className="mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <ArrowLeft size={15} aria-hidden="true" />
        </Link>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2.5">
            <BookOpen size={18} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <h1 className="truncate text-[20px] font-semibold text-[hsl(var(--foreground))]">
              {kb?.name ?? "加载中…"}
            </h1>
          </div>
          <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
            {kb?.description?.trim() || "暂无描述"}
            {typeof kb?.doc_count === "number" ? (
              <span className="ml-2 text-[hsl(var(--swf-disabled-foreground))]">
                {typeof kb.ready_count === "number"
                  ? `${kb.ready_count}/${kb.doc_count} 份文档已索引`
                  : `${kb.doc_count} 份文档`}
              </span>
            ) : null}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canEdit ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1.5 rounded-[10px] border border-[hsl(var(--border))] px-3 py-2 text-[13px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            {busy ? (
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <Upload size={13} aria-hidden="true" />
            )}
            {busy ? "上传中…" : "上传文档"}
          </button>
          ) : null}
          <button
            type="button"
            onClick={() => navigate(`/chat?kb=${kbId}`)}
            className="flex items-center gap-1.5 rounded-[10px] bg-[hsl(var(--primary))] px-3.5 py-2 text-[13px] text-[hsl(var(--primary-foreground))]"
          >
            <MessageSquarePlus size={13} aria-hidden="true" />
            去提问
          </button>
        </div>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          onPickFiles(event.target.files)
          event.target.value = ""
        }}
      />

      <div
        className={cn(
          "overflow-hidden rounded-xl border transition-colors",
          dragOver
            ? "border-[hsl(var(--foreground))] bg-[hsl(var(--accent)/0.4)]"
            : "border-[hsl(var(--border))] bg-[hsl(var(--card))]",
        )}
      >
        {docsQuery.isPending ? (
          <p className="px-5 py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">加载中…</p>
        ) : docsQuery.isError ? (
          <div className="px-5 py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
            <p>文档列表暂时无法读取</p>
            <button
              type="button"
              onClick={() => void docsQuery.refetch()}
              className="mt-2 rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
            >
              重试
            </button>
          </div>
        ) : docs.length === 0 ? (
          <div className="px-5 py-12 text-center">
            <FileText size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">
              {dragOver ? "松开鼠标上传" : "库里还没有文档"}
            </p>
            <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">
              {canEdit ? '点右上角"上传文档"，或把文件直接拖进这个页面' : "等库的主人上传文档后就能提问了"}
            </p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-[hsl(var(--border))] text-xs text-[hsl(var(--muted-foreground))]">
              <tr>
                <th className="px-5 py-2.5 font-medium">文档</th>
                <th className="px-4 py-2.5 font-medium">状态</th>
                <th className="px-4 py-2.5 font-medium">大小</th>
                {canEdit ? <th className="px-4 py-2.5 text-right font-medium">操作</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-[hsl(var(--border))]">
              {docs.map((doc) => {
                const status = docStatus(doc)
                const confirming = confirmingDocId === doc.id
                return (
                  <tr key={doc.id}>
                    <td className="max-w-0 px-5 py-3">
                      <p className="truncate font-medium text-[hsl(var(--foreground))]" title={doc.path ?? undefined}>
                        {docName(doc)}
                      </p>
                      {doc.error ? (
                        <p className="mt-0.5 truncate text-xs text-[hsl(var(--swf-danger))]" title={doc.error}>
                          {doc.error}
                        </p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <span className={cn("rounded-full px-2 py-0.5 text-[11px] ring-1", status.className)}>
                        {status.label}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-[hsl(var(--muted-foreground))]">
                      {formatSize(doc.size)}
                    </td>
                    {canEdit ? (
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      <button
                        type="button"
                        title="重建索引"
                        disabled={refreshDocMutation.isPending}
                        onClick={() => refreshDocMutation.mutate(doc.id)}
                        className="mr-1 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                      {confirming ? (
                        <button
                          type="button"
                          disabled={deleteDocMutation.isPending}
                          onClick={() => deleteDocMutation.mutate(doc.id)}
                          onBlur={() => setConfirmingDocId(null)}
                          className="rounded-md bg-[hsl(var(--swf-danger-soft))] px-2 py-1 text-xs text-[hsl(var(--swf-danger))] disabled:opacity-50"
                        >
                          {deleteDocMutation.isPending ? "删除中…" : "确认删除？"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="删除文档"
                          onClick={() => setConfirmingDocId(doc.id)}
                          className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]"
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      )}
                    </td>
                    ) : null}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
