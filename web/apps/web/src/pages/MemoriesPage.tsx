import { memoriesApi, type Memory } from "@/agent"
import { MEMORY_CONTENT_MAX_LENGTH } from "@/components/memory/constants"
import { Button } from "@blade-hq/ui/composites/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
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
import { useMemo, useState } from "react"
import { useLocation } from "wouter"
import { MemoryCreateDialog } from "@/components/memory/MemoryCreateDialog"
import { DeleteMemoryDialog, type PendingMemoryDelete } from "./memories/DeleteMemoryDialog"
import { FILTER_ALL, FilterSelect } from "./memories/FilterSelect"
import { MemoryContent } from "./memories/MemoryContent"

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

  // 记忆页从对话和软件工厂都进得来，返回按钮要回到来处；直接输网址打开时才兜底去对话。
  const goBack = () => {
    if (window.history.length > 1) {
      window.history.back()
      return
    }
    navigate("/chat")
  }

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

  // 删除是不可逆的，先确认再执行；失败也要说清楚，否则用户只会看到"点了没反应"。
  const [pendingDelete, setPendingDelete] = useState<PendingMemoryDelete | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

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
    setActionError(null)
  }

  const failWith = (prefix: string) => (err: Error) => {
    // 先收起确认弹窗，否则它会盖住页面顶部的失败提示。
    setPendingDelete(null)
    setActionError(`${prefix}：${err.message || "请稍后重试"}`)
  }

  const deleteMutation = useMutation({
    mutationFn: (id: number) => memoriesApi.deleteMemory(id),
    onSuccess: () => {
      setPendingDelete(null)
      invalidate()
    },
    onError: failWith("删除失败"),
  })

  const patchMutation = useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) =>
      memoriesApi.patchMemory(id, disabled),
    onSuccess: invalidate,
    onError: failWith("操作失败"),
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
    onError: failWith("保存失败"),
  })

  const batchMutation = useMutation({
    mutationFn: ({ action }: { action: "delete" | "disable" | "enable" }) =>
      memoriesApi.batchMemories(action, Array.from(selectedIds)),
    onSuccess: () => {
      setPendingDelete(null)
      invalidate()
    },
    onError: failWith("批量操作失败"),
  })

  const deletePending =
    pendingDelete?.kind === "batch" ? batchMutation.isPending : deleteMutation.isPending

  const confirmDelete = () => {
    if (!pendingDelete || deletePending) return
    setActionError(null)
    if (pendingDelete.kind === "single") {
      deleteMutation.mutate(pendingDelete.memory.id)
    } else {
      batchMutation.mutate({ action: "delete" })
    }
  }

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
    : editContent.length > MEMORY_CONTENT_MAX_LENGTH
      ? `内容不能超过 ${MEMORY_CONTENT_MAX_LENGTH} 字`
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
  // "自己 vs 他人"分类：editable 恰好就是"我是不是这条记忆的写入者"，两者天然
  // 等价，不用另外算一遍。
  const myItems = editableItems
  const otherItems = items.filter((m) => m.editable === false)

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
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-[960px] px-6 py-8">
        {/* Header */}
        <div className="mb-6 flex items-center gap-3">
          <button
            type="button"
            onClick={goBack}
            className="rounded-lg p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
            title="返回"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <h1 className="text-2xl font-bold text-foreground">我的记忆</h1>
          <span className="text-sm text-muted-foreground">
            {memoryDisabled ? "" : `共 ${total} 条`}
          </span>
          <Button
            type="button"
            onClick={() => setCreateOpen(true)}
            disabled={memoryDisabled}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            新增记忆
          </Button>
        </div>

        {actionError && (
          <div className="mb-5 flex items-start gap-3 rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger)/0.08)] px-4 py-3 text-sm text-[hsl(var(--swf-danger))]">
            <span className="flex-1">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="rounded-md p-0.5 transition hover:opacity-70"
              aria-label="关闭提示"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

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
              <FilterSelect
                value={typeFilter}
                onValueChange={(value) => {
                  setTypeFilter(value)
                  setPage(0)
                }}
              >
                <SelectItem value={FILTER_ALL}>全部类型</SelectItem>
                <SelectItem value="feedback">用户反馈</SelectItem>
                <SelectItem value="experience">试错经验</SelectItem>
              </FilterSelect>
              <FilterSelect
                value={scopeFilter}
                onValueChange={(value) => {
                  setScopeFilter(value)
                  setPage(0)
                }}
              >
                <SelectItem value={FILTER_ALL}>全部归属</SelectItem>
                <SelectItem value="user">我的记忆</SelectItem>
                <SelectItem value="biz_role">角色共享</SelectItem>
                <SelectItem value="skill_comment">技能备注</SelectItem>
              </FilterSelect>
              {/* SKILL_FILTER_ALL 是 ""，FilterSelect 负责把它和下拉里的 FILTER_ALL 互相映射。 */}
              <FilterSelect
                value={skillFilter}
                onValueChange={(value) => {
                  setSkillFilter(value)
                  setPage(0)
                }}
              >
                <SelectItem value={FILTER_ALL}>全部来源</SelectItem>
                <SelectItem value={SKILL_FILTER_GENERAL}>通用记忆</SelectItem>
                {skillNames.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </FilterSelect>
              <FilterSelect
                value={statusFilter}
                onValueChange={(value) => {
                  setStatusFilter(value)
                  setPage(0)
                }}
              >
                <SelectItem value={FILTER_ALL}>全部状态</SelectItem>
                <SelectItem value="active">启用中</SelectItem>
                <SelectItem value="disabled">已停用</SelectItem>
              </FilterSelect>
            </div>

            {/* Batch actions */}
            {selectedIds.size > 0 && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-border/80 bg-card px-4 py-2">
                <span className="text-sm text-muted-foreground">已选 {selectedIds.size} 条</span>
                <div className="ml-auto flex gap-2">
                  <Button
                    type="button"
                    onClick={() => batchMutation.mutate({ action: "disable" })}
                    disabled={batchMutation.isPending}
                    className="rounded-md bg-secondary px-3 py-1 text-xs text-secondary-foreground transition hover:bg-accent"
                  >
                    停用
                  </Button>
                  <Button
                    type="button"
                    onClick={() => batchMutation.mutate({ action: "enable" })}
                    disabled={batchMutation.isPending}
                    className="rounded-md bg-secondary px-3 py-1 text-xs text-secondary-foreground transition hover:bg-accent"
                  >
                    启用
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setPendingDelete({ kind: "batch", count: selectedIds.size })}
                    disabled={batchMutation.isPending}
                    className="rounded-md px-3 py-1 text-xs bg-[hsl(var(--swf-danger))] text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:opacity-90"
                  >
                    删除
                  </Button>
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
                {/* 自己的记忆排前面，角色共享的排后面，用小标题分开显示。 */}
                {[...myItems, ...otherItems].map((mem, index, grouped) => {
                  const isEditing = editingId === mem.id
                  const isExpanded = expandedIds.has(mem.id)
                  // 角色/技能记忆所有人都能查看，但只有写入者能改内容/删除；别人看到
                  // 编辑/删除按钮点下去只会失败，不如不显示。
                  const canEdit = mem.editable !== false
                  // 启停不一样：任何看得到这条记忆的人都能单独为自己启停（不影响
                  // 别人），不受 canEdit 限制——这是共享记忆场景下唯一非所有者也
                  // 能操作的动作。
                  const canToggle = mem.can_toggle !== false
                  const showGroupHeader =
                    index === 0 || grouped[index - 1].editable !== mem.editable

                  return (
                    <div key={mem.id}>
                      {showGroupHeader && (
                        <div className="mb-2 mt-1 px-1 text-xs font-medium text-muted-foreground first:mt-0">
                          {canEdit ? "我的记忆" : "角色共享"}
                        </div>
                      )}
                      <article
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
                                maxLength={MEMORY_CONTENT_MAX_LENGTH + 1}
                                className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm leading-6 text-foreground focus:border-ring focus:outline-none"
                              />
                              {editContentError && (
                                <p className="text-xs text-[hsl(var(--swf-danger))]">{editContentError}</p>
                              )}
                              <div className="flex flex-wrap items-center gap-2">
                                <Select
                                  value={editType}
                                  onValueChange={(value) =>
                                    setEditType(value as "feedback" | "experience")
                                  }
                                >
                                  <SelectTrigger className="!h-[30px] rounded-md border-border bg-muted px-2 text-xs text-foreground dark:bg-muted dark:hover:bg-muted">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="feedback">用户反馈</SelectItem>
                                    <SelectItem value="experience">试错经验</SelectItem>
                                  </SelectContent>
                                </Select>
                                <input
                                  type="text"
                                  placeholder="关联技能（留空为通用经验）"
                                  value={editSkillName}
                                  onChange={(e) => setEditSkillName(e.target.value)}
                                  className="rounded-md border border-border bg-muted px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
                                />
                                <span className="text-xs text-muted-foreground">
                                  {editContent.length}/{MEMORY_CONTENT_MAX_LENGTH}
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
                            {canEdit ? null : (
                              <span>角色共享{canToggle ? "" : " · 只读"}</span>
                            )}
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

                          {!isEditing && (canEdit || canToggle) && (
                            <div className="flex items-center justify-end gap-1.5">
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() => startEdit(mem)}
                                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                  title="编辑"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {canToggle && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    patchMutation.mutate({
                                      id: mem.id,
                                      disabled: !mem.disabled,
                                    })
                                  }
                                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                  title={
                                    mem.disabled
                                      ? canEdit
                                        ? "启用"
                                        : "为自己启用（不影响其他人）"
                                      : canEdit
                                        ? "停用"
                                        : "为自己停用（不影响其他人）"
                                  }
                                >
                                  {mem.disabled ? (
                                    <Check className="h-3.5 w-3.5" />
                                  ) : (
                                    <Ban className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              )}
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() => setPendingDelete({ kind: "single", memory: mem })}
                                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-[hsl(var(--swf-danger))]"
                                  title="删除"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                    </div>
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

        <DeleteMemoryDialog
          pendingDelete={pendingDelete}
          deletePending={deletePending}
          onDismiss={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      </div>
    </div>
  )
}
