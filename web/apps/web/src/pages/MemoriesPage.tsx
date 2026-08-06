import { memoriesApi, type Memory } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import { MemoryCreateDialog } from "@/components/memory/MemoryCreateDialog"

const TYPE_LABELS: Record<string, string> = {
  feedback: "用户反馈",
  experience: "试错经验",
}

const SCOPE_LABELS: Record<string, string> = {
  user: "我的记忆",
  biz_role: "角色共享",
  skill_comment: "技能备注",
}

const PAGE_SIZE = 20

/** Use "" as "all skills" sentinel in the filter select. */
const SKILL_FILTER_ALL = ""
/** Use a special value for "general only" (skill_name IS NULL). */
const SKILL_FILTER_GENERAL = "__general__"

function MemoryContent({
  content,
  expanded,
  onToggle,
}: {
  content: string
  expanded: boolean
  onToggle: () => void
}) {
  const contentRef = useRef<HTMLParagraphElement>(null)
  const [canExpand, setCanExpand] = useState(false)

  useEffect(() => {
    const element = contentRef.current
    if (!element) return
    if (!content) {
      setCanExpand(false)
      return
    }

    const updateCanExpand = () => {
      if (expanded) {
        setCanExpand(true)
        return
      }
      setCanExpand(element.scrollHeight > element.clientHeight + 1)
    }

    updateCanExpand()
    const observer = new ResizeObserver(updateCanExpand)
    observer.observe(element)
    return () => observer.disconnect()
  }, [content, expanded])

  return (
    <>
      <p
        ref={contentRef}
        className={`whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground ${
          expanded ? "" : "line-clamp-4"
        }`}
      >
        {content}
      </p>
      {canExpand && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-1 text-xs font-medium text-primary transition hover:opacity-80"
        >
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </>
  )
}

function formatDateTime(value: string | null) {
  if (!value) return "-"
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

export function MemoriesPage() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()

  // Filters
  const [keyword, setKeyword] = useState("")
  const [typeFilter, setTypeFilter] = useState("")
  const [scopeFilter, setScopeFilter] = useState("")
  const [skillFilter, setSkillFilter] = useState(SKILL_FILTER_ALL)
  const [statusFilter, setStatusFilter] = useState("")
  const [page, setPage] = useState(0)

  // Selection
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false)

  // Edit state
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editContent, setEditContent] = useState("")
  const [editType, setEditType] = useState<"feedback" | "experience">("feedback")
  const [editSkillName, setEditSkillName] = useState("")

  // Fetch all memories (no filter) to extract unique skill names for the filter dropdown
  const { data: allData } = useQuery({
    queryKey: ["memories", "all-skills"],
    queryFn: () => memoriesApi.listMemories({ limit: 100 }),
    staleTime: 30_000,
  })
  const skillNames = useMemo(() => {
    if (!allData?.items) return []
    const names = new Set<string>()
    for (const m of allData.items) {
      if (m.skill_name) names.add(m.skill_name)
    }
    return Array.from(names).sort()
  }, [allData])

  const queryParams = useMemo(
    () => ({
      keyword: keyword || undefined,
      type: typeFilter || undefined,
      scope: scopeFilter || undefined,
      skill_name:
        skillFilter === SKILL_FILTER_ALL
          ? undefined
          : skillFilter === SKILL_FILTER_GENERAL
            ? "__none__"
            : skillFilter,
      status: statusFilter || undefined,
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
    }),
    [keyword, typeFilter, scopeFilter, skillFilter, statusFilter, page],
  )

  const { data, isLoading, error, isError } = useQuery({
    queryKey: ["memories", queryParams],
    queryFn: () => memoriesApi.listMemories(queryParams),
    retry: (failureCount, err) => {
      if (/501|Memory feature not enabled/i.test(err?.message ?? "")) return false
      return failureCount < 2
    },
  })

  const memoryDisabled = isError && /501|Memory feature not enabled/i.test(error?.message ?? "")
  const items = data?.items ?? []
  const total = data?.total ?? 0
  const totalPages = Math.ceil(total / PAGE_SIZE)

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["memories"] })
    setSelectedIds(new Set())
  }

  const deleteMutation = useMutation({
    mutationFn: (id: number) => memoriesApi.deleteMemory(id),
    onSuccess: invalidate,
  })

  const patchMutation = useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) =>
      memoriesApi.patchMemory(id, disabled),
    onSuccess: invalidate,
  })

  const updateMutation = useMutation({
    mutationFn: ({
      id,
      content,
      type,
      skill_name,
    }: {
      id: number
      content: string
      type: string
      skill_name: string | null
    }) =>
      memoriesApi.updateMemory(id, {
        content,
        type: type as "feedback" | "experience",
        skill_name,
      }),
    onSuccess: () => {
      setEditingId(null)
      invalidate()
    },
  })

  const batchMutation = useMutation({
    mutationFn: ({ action }: { action: "delete" | "disable" | "enable" }) =>
      memoriesApi.batchMemories(action, Array.from(selectedIds)),
    onSuccess: invalidate,
  })

  const startEdit = (mem: Memory) => {
    setEditingId(mem.id)
    setEditContent(mem.content)
    setEditType(mem.type)
    setEditSkillName(mem.skill_name ?? "")
  }

  const cancelEdit = () => setEditingId(null)

  const editContentTrimmed = editContent.trim()
  const editContentError = !editContentTrimmed
    ? "内容不能为空"
    : editContent.length > 500
      ? "内容不能超过 500 字"
      : null

  const submitEdit = () => {
    if (!editingId || editContentError) return
    updateMutation.mutate({
      id: editingId,
      content: editContentTrimmed,
      type: editType,
      skill_name: editSkillName || null,
    })
  }

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // 只读的共享记忆不参与批量操作：选中了也删不掉，只会让"删除 N 条"和实际结果对不上。
  const editableItems = items.filter((m) => m.editable !== false)

  const toggleSelectAll = () => {
    if (selectedIds.size === editableItems.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(editableItems.map((m) => m.id)))
    }
  }

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const metaText = (mem: Memory) => {
    const parts = [
      TYPE_LABELS[mem.type] ?? mem.type,
      SCOPE_LABELS[mem.scope ?? ""] ?? mem.scope ?? "我的记忆",
      mem.skill_name ? `来源 ${mem.skill_name}` : "通用记忆",
      mem.topic ? `主题 ${mem.topic}` : null,
      `最近使用 ${formatDateTime(mem.last_hit_at)}`,
      `创建 ${formatDateTime(mem.created_at)}`,
    ].filter(Boolean)
    return parts.join(" · ")
  }

  return (
    <div className="h-[calc(100vh-3.5rem)] overflow-y-auto bg-background text-foreground">
      <div className="mx-auto max-w-[960px] px-6 py-8">
        {/* Header */}
        <div className="mb-6 flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate("/chat")}
            className="rounded-lg p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <h1 className="text-2xl font-bold text-foreground">我的记忆</h1>
          <span className="text-sm text-muted-foreground">
            {memoryDisabled ? "" : `共 ${total} 条`}
          </span>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            disabled={memoryDisabled}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            新增记忆
          </button>
        </div>

        {memoryDisabled && (
          <div className="mb-6 rounded-lg border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-4 py-3 text-sm">
            <p className="font-medium text-[hsl(var(--swf-warning))]">记忆服务不可用</p>
            <p className="mt-1 text-muted-foreground">
              请联系管理员检查 mem0、Chroma 和 embedding 模型配置。
            </p>
          </div>
        )}

        {!memoryDisabled && (
          <>
            {/* Filters */}
            <div className="mb-5 flex flex-wrap items-center gap-2.5">
              <div className="relative min-w-[260px] flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  placeholder="搜索记忆内容..."
                  value={keyword}
                  onChange={(e) => {
                    setKeyword(e.target.value)
                    setPage(0)
                  }}
                  className="w-full rounded-lg border border-border/80 bg-card py-2 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground transition focus:border-ring focus:outline-none"
                />
              </div>
              <select
                value={typeFilter}
                onChange={(e) => {
                  setTypeFilter(e.target.value)
                  setPage(0)
                }}
                className="rounded-lg border border-border/80 bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none"
              >
                <option value="">全部类型</option>
                <option value="feedback">用户反馈</option>
                <option value="experience">试错经验</option>
              </select>
              <select
                value={scopeFilter}
                onChange={(e) => {
                  setScopeFilter(e.target.value)
                  setPage(0)
                }}
                className="rounded-lg border border-border/80 bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none"
              >
                <option value="">全部归属</option>
                <option value="user">我的记忆</option>
                <option value="biz_role">角色共享</option>
                <option value="skill_comment">技能备注</option>
              </select>
              <select
                value={skillFilter}
                onChange={(e) => {
                  setSkillFilter(e.target.value)
                  setPage(0)
                }}
                className="rounded-lg border border-border/80 bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none"
              >
                <option value={SKILL_FILTER_ALL}>全部来源</option>
                <option value={SKILL_FILTER_GENERAL}>通用记忆</option>
                {skillNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value)
                  setPage(0)
                }}
                className="rounded-lg border border-border/80 bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none"
              >
                <option value="">全部状态</option>
                <option value="active">启用中</option>
                <option value="disabled">已停用</option>
              </select>
            </div>

            {/* Batch actions */}
            {selectedIds.size > 0 && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-border/80 bg-card px-4 py-2">
                <span className="text-sm text-muted-foreground">已选 {selectedIds.size} 条</span>
                <div className="ml-auto flex gap-2">
                  <button
                    type="button"
                    onClick={() => batchMutation.mutate({ action: "disable" })}
                    disabled={batchMutation.isPending}
                    className="rounded-md bg-secondary px-3 py-1 text-xs text-secondary-foreground transition hover:bg-accent"
                  >
                    停用
                  </button>
                  <button
                    type="button"
                    onClick={() => batchMutation.mutate({ action: "enable" })}
                    disabled={batchMutation.isPending}
                    className="rounded-md bg-secondary px-3 py-1 text-xs text-secondary-foreground transition hover:bg-accent"
                  >
                    启用
                  </button>
                  <button
                    type="button"
                    onClick={() => batchMutation.mutate({ action: "delete" })}
                    disabled={batchMutation.isPending}
                    className="rounded-md px-3 py-1 text-xs bg-[hsl(var(--swf-danger))] text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:opacity-90"
                  >
                    删除
                  </button>
                </div>
              </div>
            )}

            {/* List */}
            {isLoading ? (
              <div className="flex items-center justify-center py-20">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            ) : items.length === 0 ? (
              <div className="py-20 text-center text-sm text-muted-foreground">暂无记忆记录</div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={
                      selectedIds.size === editableItems.length && editableItems.length > 0
                    }
                    onChange={toggleSelectAll}
                    disabled={editableItems.length === 0}
                    className="rounded border-border disabled:opacity-40"
                  />
                  <span>全选当前页</span>
                </div>
                {items.map((mem) => {
                  const isEditing = editingId === mem.id
                  const isExpanded = expandedIds.has(mem.id)
                  // 角色/技能记忆所有人都能查看，但只有写入者能改；别人看到编辑按钮
                  // 点下去只会失败，不如不显示。
                  const canEdit = mem.editable !== false

                  return (
                    <article
                      key={mem.id}
                      className={`group rounded-lg border border-border/80 bg-card px-4 py-4 text-sm transition hover:border-border hover:bg-muted/20 ${
                        mem.disabled ? "opacity-65" : ""
                      }`}
                    >
                      <div className="flex gap-3">
                        <div className="pt-1">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(mem.id)}
                            onChange={() => toggleSelect(mem.id)}
                            disabled={!canEdit}
                            className="rounded border-border disabled:opacity-40"
                          />
                        </div>

                        <div className="min-w-0 flex-1">
                          {isEditing ? (
                            <div className="flex flex-col gap-2">
                              <textarea
                                value={editContent}
                                onChange={(e) => setEditContent(e.target.value)}
                                rows={4}
                                maxLength={500}
                                className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm leading-6 text-foreground focus:border-ring focus:outline-none"
                              />
                              {editContentError && (
                                <p className="text-xs text-[hsl(var(--swf-danger))]">{editContentError}</p>
                              )}
                              <div className="flex flex-wrap items-center gap-2">
                                <select
                                  value={editType}
                                  onChange={(e) =>
                                    setEditType(e.target.value as "feedback" | "experience")
                                  }
                                  className="rounded-md border border-border bg-muted px-2 py-1.5 text-xs text-foreground"
                                >
                                  <option value="feedback">用户反馈</option>
                                  <option value="experience">试错经验</option>
                                </select>
                                <input
                                  type="text"
                                  placeholder="关联技能（留空为通用经验）"
                                  value={editSkillName}
                                  onChange={(e) => setEditSkillName(e.target.value)}
                                  className="rounded-md border border-border bg-muted px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
                                />
                                <span className="text-xs text-muted-foreground">
                                  {editContent.length}/500
                                </span>
                                <div className="ml-auto flex gap-1">
                                  <button
                                    type="button"
                                    onClick={submitEdit}
                                    disabled={!!editContentError || updateMutation.isPending}
                                    className="rounded-md p-1 text-[hsl(var(--swf-success))] transition hover:bg-[hsl(var(--swf-success-soft))] disabled:opacity-40"
                                    title={editContentError ?? "保存"}
                                  >
                                    <Check className="h-4 w-4" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={cancelEdit}
                                    className="rounded-md p-1 text-muted-foreground transition hover:bg-secondary"
                                    title="取消"
                                  >
                                    <X className="h-4 w-4" />
                                  </button>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <MemoryContent
                              content={mem.content}
                              expanded={isExpanded}
                              onToggle={() => toggleExpand(mem.id)}
                            />
                          )}

                          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span>{metaText(mem)}</span>
                            {mem.owner && mem.scope !== "user" ? (
                              <span className="truncate">负责人 {mem.owner}</span>
                            ) : null}
                            {canEdit ? null : <span>他人共享 · 只读</span>}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-col items-end justify-between gap-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                              mem.disabled
                                ? "bg-muted text-muted-foreground"
                                : "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                            }`}
                          >
                            {mem.disabled ? "已停用" : "启用中"}
                          </span>

                          {!isEditing && canEdit && (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => startEdit(mem)}
                                className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                title="编辑"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  patchMutation.mutate({
                                    id: mem.id,
                                    disabled: !mem.disabled,
                                  })
                                }
                                className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                title={mem.disabled ? "启用" : "停用"}
                              >
                                {mem.disabled ? (
                                  <Check className="h-3.5 w-3.5" />
                                ) : (
                                  <Ban className="h-3.5 w-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => deleteMutation.mutate(mem.id)}
                                className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-[hsl(var(--swf-danger))]"
                                title="删除"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}

            {/* Pagination */}
            {totalPages > 1 && (
              <div className="mt-4 flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0}
                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted disabled:opacity-30"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="text-sm text-muted-foreground">
                  {page + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  disabled={page >= totalPages - 1}
                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted disabled:opacity-30"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </>
        )}

        <MemoryCreateDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={invalidate} />
      </div>
    </div>
  )
}
