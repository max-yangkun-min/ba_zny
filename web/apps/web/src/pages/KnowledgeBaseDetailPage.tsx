import { useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import {
  ArrowLeft,
  BookOpen,
  FileText,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Settings2,
  Store,
  Trash2,
  Upload,
} from "lucide-react"
import { toast } from "sonner"
import { Link, useLocation, useParams } from "wouter"
import { knowledgeApi } from "@/agent/api/registry"
import { isExternalKb } from "@/agent/schemas/knowledge-base"
import type { KnowledgeBaseDocument, NetdiskRefreshSummary } from "@/agent/schemas/knowledge-base"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { cn } from "@/lib/utils"
import { KbSettingsDialog } from "../components/knowledge/KbSettingsDialog"
import { NetdiskFilePicker } from "../components/knowledge/NetdiskFilePicker"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 知识库详情页：对齐 bh 详情页的管理闭环——文档列表/状态、添加文档（上传/
 * 网盘导入/网盘刷新）、库设置、上架状态机（申请上架/撤回/下架）、删库，
 * 常驻"去提问"。切片查看、分享、管理员审核留能力中心。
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

/** 自己库的上架状态徽章（bh 状态机 private→pending→public，标签同 bh）。 */
const VISIBILITY_BADGES: Record<string, { label: string; className: string }> = {
  private: {
    label: "私有",
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] ring-[hsl(var(--border))]",
  },
  pending: {
    label: "审核中",
    className:
      "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
  },
  public: {
    label: "已上架",
    className:
      "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.3)]",
  },
}

function docStatus(doc: KnowledgeBaseDocument, external = false) {
  const status = (doc.status ?? "").toLowerCase()
  const fallback = {
    label: "处理中",
    className:
      "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
  }
  // 外部库的解析和索引都在平台侧做，说"索引中"会让人以为是 Blade 在忙。
  if (external && status === "indexing") return { ...(DOC_STATUS[status] ?? fallback), label: "平台解析中" }
  return DOC_STATUS[status] ?? fallback
}

/** 直开别人公开库的链接也会看到管理按钮（installed 判不出所有权），403 时说清楚。 */
function writeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof BladeApiError && error.status === 403) {
    return "这个库由创建者管理，你没有修改权限"
  }
  return fallback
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
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [confirmingKbDelete, setConfirmingKbDelete] = useState(false)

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
      toast.error(
        writeErrorMessage(error, error instanceof Error ? error.message : "上传失败，请稍后重试"),
      ),
  })
  const refreshDocMutation = useMutation({
    // 网盘导入的文档"重建"=从网盘重新获取；手动上传的走 reindex——
    // bh 的 documents/{id}/refresh 对上传件直接 409，两条路不能混。
    mutationFn: (doc: KnowledgeBaseDocument): Promise<{ status?: string } | unknown> =>
      doc.source_type === "bos"
        ? knowledgeApi.refreshDocument(kbId, doc.id)
        : knowledgeApi.reindexDocument(kbId, doc.id),
    onSuccess: (data, doc) => {
      if (doc.source_type !== "bos") {
        toast.success("已加入重建索引队列")
      } else {
        // 网盘刷新是同步比对：三种结果分别说清楚，别把"没变化"报成"进行中"。
        const status = (data as { status?: string } | null)?.status
        if (status === "unchanged") toast.success("网盘里的版本没有变化")
        else if (status === "source_missing") toast.warning("源文件已不在网盘，可以删除这个文档或恢复网盘文件")
        else toast.success("已重新获取网盘版本，索引进行中")
      }
      invalidateAll()
    },
    onError: (error) => toast.error(writeErrorMessage(error, "重建索引失败，请稍后重试")),
  })
  const deleteDocMutation = useMutation({
    mutationFn: (docId: number) => knowledgeApi.deleteDocument(kbId, docId),
    onSuccess: () => {
      setConfirmingDocId(null)
      toast.success("文档已删除")
      invalidateAll()
    },
    onError: (error) => toast.error(writeErrorMessage(error, "删除失败，请稍后重试")),
  })
  const importMutation = useMutation({
    mutationFn: (paths: string[]) => knowledgeApi.importFromNetdisk(kbId, paths),
    onSuccess: (result) => {
      setPickerOpen(false)
      const okCount = result.documents?.length ?? 0
      const errors = result.errors ?? []
      if (errors.length > 0) {
        // 部分成功也要把失败路径说出来，不能让用户以为都进来了。
        toast.warning(
          `已导入 ${okCount} 个文档，${errors.length} 项失败：${errors
            .slice(0, 3)
            .map((item) => item.path.split("/").filter(Boolean).at(-1) || item.path)
            .join("、")}${errors.length > 3 ? " 等" : ""}`,
        )
      } else {
        toast.success(`已从网盘导入 ${okCount} 个文档，索引进行中`)
      }
      invalidateAll()
    },
    onError: (error) => toast.error(writeErrorMessage(error, "网盘导入失败，请稍后重试")),
  })
  const refreshAllMutation = useMutation({
    mutationFn: () => knowledgeApi.refreshFromNetdisk(kbId),
    onSuccess: (summary: NetdiskRefreshSummary) => {
      const queued = summary.queued ?? 0
      const missing = summary.source_missing ?? 0
      const skipped = summary.skipped ?? 0
      const errors = summary.errors ?? []
      // bh 整体回 200，逐文件失败在 errors、索引中的在 skipped——不能一律报成功。
      if (errors.length > 0) {
        toast.warning(
          `${queued} 个文档已重新获取，${errors.length} 个失败：${errors
            .slice(0, 3)
            .map((item) => item.path.split("/").filter(Boolean).at(-1) || item.path)
            .join("、")}${errors.length > 3 ? " 等" : ""}`,
        )
      } else if (queued === 0 && missing === 0 && skipped > 0) {
        toast.info(`有 ${skipped} 个文档正在索引中，这次先跳过了，稍后再试`)
      } else if (queued === 0 && missing === 0) {
        toast.success("网盘来源的文档都没有变化")
      } else {
        toast.success(
          `已重新获取 ${queued} 个有更新的文档${missing > 0 ? `，${missing} 个源文件已不在网盘` : ""}`,
        )
      }
      invalidateAll()
    },
    onError: (error) => toast.error(writeErrorMessage(error, "从网盘刷新失败，请稍后重试")),
  })
  const publishMutation = useMutation({
    mutationFn: (action: "publish" | "unpublish") =>
      action === "publish" ? knowledgeApi.publish(kbId) : knowledgeApi.unpublish(kbId),
    onSuccess: (_data, action) => {
      toast.success(action === "publish" ? "已提交上架申请，等管理员审核" : "已撤下")
      invalidateAll()
      void queryClient.invalidateQueries({ queryKey: ["registry", "kb-market"] })
    },
    onError: (error) => {
      // 409=状态已被别处（能力中心/管理员）改掉，把最新状态拉回来。
      if (error instanceof BladeApiError && error.status === 409) {
        toast.error("上架状态刚发生了变化，已为你刷新，请再看一眼")
      } else {
        toast.error(writeErrorMessage(error, "操作失败，请稍后重试"))
      }
      invalidateAll()
    },
  })
  const deleteKbMutation = useMutation({
    mutationFn: () => knowledgeApi.remove(kbId),
    onSuccess: () => {
      toast.success("知识库已删除")
      // 详情/文档缓存必须清掉，否则后退键会回到一个还长着全套按钮的僵尸页。
      queryClient.removeQueries({ queryKey: ["registry", "kb-detail", kbId] })
      queryClient.removeQueries({ queryKey: ["registry", "kb-docs", kbId] })
      void queryClient.invalidateQueries({ queryKey: ["registry", "knowledge-bases"] })
      void queryClient.invalidateQueries({ queryKey: ["registry", "kb-market"] })
      navigate("/knowledge")
    },
    onError: (error) => toast.error(writeErrorMessage(error, "删除失败，请稍后重试")),
  })
  const uninstallMutation = useMutation({
    mutationFn: () => knowledgeApi.uninstall(kbId),
    onSuccess: () => {
      toast.success("已取消安装，可随时去市场重新安装")
      void queryClient.invalidateQueries({ queryKey: ["registry", "knowledge-bases"] })
      void queryClient.invalidateQueries({ queryKey: ["registry", "kb-market"] })
      navigate("/knowledge")
    },
    onError: () => toast.error("操作失败，请稍后重试"),
  })

  const onPickFiles = (list: FileList | null) => {
    const files = Array.from(list ?? [])
    if (files.length > 0) uploadMutation.mutate(files)
  }

  const kb = kbQuery.data
  const docs = useMemo(() => docsQuery.data ?? [], [docsQuery.data])
  const busy = uploadMutation.isPending || importMutation.isPending
  // installed=true 表示这是别人上架、自己安装的库（bh 语义：自己的库该字段
  // 恒 false）——安装是收藏不是所有权，写操作会被 hub 拒绝，这里直接只读。
  // kb 未加载完按只读处理，避免控件先闪出来再消失。
  const canEdit = kb ? kb.installed !== true : false
  // 存放在外部平台的库：解析检索都在平台侧，也不能上架到市场。
  const external = isExternalKb(kb)
  // bh 详情接口按这个库的引擎给出能收的扩展名；没给就不自己拦。
  const kbSupportedExt = useMemo(() => kb?.supported_ext ?? [], [kb?.supported_ext])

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
            {canEdit && kb?.visibility && VISIBILITY_BADGES[kb.visibility] ? (
              <span
                className={cn(
                  "shrink-0 rounded-full px-2 py-0.5 text-[11px] ring-1",
                  VISIBILITY_BADGES[kb.visibility].className,
                )}
              >
                {VISIBILITY_BADGES[kb.visibility].label}
              </span>
            ) : null}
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
            {external ? (
              <span
                className="ml-2 text-[hsl(var(--swf-disabled-foreground))]"
                title={`文档在 ${kb?.platform_name ?? kb?.engine} 上解析和检索`}
              >
                存放 {kb?.platform_name ?? kb?.engine}
              </span>
            ) : null}
          </p>
          {canEdit && kb?.visibility === "private" && kb?.reject_reason?.trim() ? (
            <p className="text-[12px] text-[hsl(var(--swf-danger))]">
              上次上架申请被驳回：{kb.reject_reason}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canEdit ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={busy}
                    className="flex items-center gap-1.5 rounded-[10px] border border-[hsl(var(--border))] px-3 py-2 text-[13px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Plus size={13} aria-hidden="true" />
                    )}
                    {busy ? "处理中…" : "添加文档"}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
                    <Upload size={13} aria-hidden="true" />
                    上传文件
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setPickerOpen(true)}>
                    <FolderOpen size={13} aria-hidden="true" />
                    从网盘选择
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={refreshAllMutation.isPending}
                    onSelect={() => refreshAllMutation.mutate()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span className="flex flex-col items-start">
                      从网盘刷新
                      <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                        把网盘来源的文档重新获取一遍
                      </span>
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <DropdownMenu onOpenChange={(next) => (!next ? setConfirmingKbDelete(false) : undefined)}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="更多操作"
                    className="grid h-[34px] w-[34px] place-items-center rounded-[10px] border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  >
                    <MoreHorizontal size={15} aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                    <Settings2 size={13} aria-hidden="true" />
                    设置
                  </DropdownMenuItem>
                  {/* 外部库不进市场（bh publish 返回 409），入口直接不给 */}
                  {!external &&
                  (kb?.visibility === "private" || kb?.visibility === "pending" || kb?.visibility === "public") ? (
                    <DropdownMenuItem
                      disabled={publishMutation.isPending}
                      onSelect={() =>
                        publishMutation.mutate(kb.visibility === "private" ? "publish" : "unpublish")
                      }
                    >
                      <Store size={13} aria-hidden="true" />
                      {kb.visibility === "private"
                        ? "申请上架到市场"
                        : kb.visibility === "pending"
                          ? "撤回上架申请"
                          : "从市场下架"}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  {confirmingKbDelete ? (
                    <DropdownMenuItem
                      disabled={deleteKbMutation.isPending}
                      onSelect={(event) => {
                        event.preventDefault()
                        deleteKbMutation.mutate()
                      }}
                      className="text-[hsl(var(--swf-danger))] focus:text-[hsl(var(--swf-danger))]"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      {deleteKbMutation.isPending ? "删除中…" : "确认删除？所有文档将一并删除，无法恢复"}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      onSelect={(event) => {
                        // 危险操作两步确认：第一次点击只切换文案，菜单保持打开。
                        event.preventDefault()
                        setConfirmingKbDelete(true)
                      }}
                      className="text-[hsl(var(--swf-danger))] focus:text-[hsl(var(--swf-danger))]"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      删除知识库
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : null}
          {kb?.installed === true ? (
            <button
              type="button"
              disabled={uninstallMutation.isPending}
              onClick={() => uninstallMutation.mutate()}
              className="rounded-[10px] border border-[hsl(var(--border))] px-3 py-2 text-[13px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
            >
              {uninstallMutation.isPending ? "取消安装中…" : "取消安装"}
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
        // 外部平台的能力表和本机解析器不同，收不了的格式先在选择框里挡住，
        // 不然要等上传完才被 bh 拒。
        accept={kbSupportedExt.length ? kbSupportedExt.join(",") : undefined}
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
              {canEdit ? '点右上角"添加文档"上传或从网盘导入，也可以把文件直接拖进这个页面' : "等库的主人上传文档后就能提问了"}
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
                const status = docStatus(doc, external)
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
                        title={doc.source_type === "bos" ? "从网盘重新获取" : "重建索引"}
                        disabled={
                          refreshDocMutation.isPending ||
                          // 网盘源已丢失的文档 bh 不允许本地重建（要么源回来刷新，要么删）。
                          (doc.source_type !== "bos" && doc.reindexable === false)
                        }
                        onClick={() => refreshDocMutation.mutate(doc)}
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

      <KbSettingsDialog
        kb={kb}
        open={settingsOpen && Boolean(kb)}
        onClose={() => setSettingsOpen(false)}
        onSaved={(saved) => {
          setSettingsOpen(false)
          // 先用 PATCH 的返回值填缓存：refetch 到达前重开弹窗必须看到新值，
          // 否则再次保存会把旧字段整包提交回去、撤销上次修改。合并而不是替换，
          // 保住 PATCH 响应里可能不带的详情字段（如统计数）。
          queryClient.setQueryData(
            ["registry", "kb-detail", kbId],
            (prev: object | undefined) => ({ ...(prev ?? {}), ...saved }),
          )
          invalidateAll()
          // 已上架的库改名/改描述后，市场列表也要跟着新。
          void queryClient.invalidateQueries({ queryKey: ["registry", "kb-market"] })
        }}
      />
      <NetdiskFilePicker
        open={pickerOpen}
        busy={importMutation.isPending}
        supportedExt={kbSupportedExt}
        onClose={() => setPickerOpen(false)}
        onConfirm={(paths) => importMutation.mutate(paths)}
      />
    </div>
  )
}
