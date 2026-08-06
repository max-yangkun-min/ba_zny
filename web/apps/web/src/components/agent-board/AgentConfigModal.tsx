import { solutionsApi, type BizRole, type Solution } from "@/agent"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, Pencil, Plus, Trash2, X } from "lucide-react"
import { useCallback, useMemo, useState } from "react"

const API = "/api/agent-board"

interface AgentConfig {
  id: number
  project_id: number
  agent_key: string
  alias: string
  solution_id: string
  biz_role_id: string
  sort_order: number
  created_at: string
  updated_at: string
}

interface FormData {
  alias: string
  solution_id: string
  biz_role_id: string
}

const EMPTY_FORM: FormData = { alias: "", solution_id: "", biz_role_id: "" }

async function fetchAgentConfigs(projectId: string): Promise<AgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) throw new Error("Failed to load agent configs")
  return resp.json()
}

export function AgentConfigModal({
  projectId,
  onClose,
}: {
  projectId: string
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => ["agent-board", "agent-configs", projectId], [projectId])

  const configsQuery = useQuery({
    queryKey,
    queryFn: () => fetchAgentConfigs(projectId),
  })

  const solutionsQuery = useQuery({
    queryKey: ["solutions"],
    queryFn: () => solutionsApi.fetchSolutions(),
    staleTime: 60_000,
  })

  const [editingId, setEditingId] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState<FormData>(EMPTY_FORM)
  const [error, setError] = useState("")

  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey }),
    [queryClient, queryKey],
  )

  const createMutation = useMutation({
    mutationFn: async (data: FormData) => {
      const resp = await fetch(`${API}/projects/${projectId}/agent-configs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      })
      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(text)
      }
      return resp.json()
    },
    onSuccess: () => {
      invalidate()
      setAdding(false)
      setForm(EMPTY_FORM)
      setError("")
    },
    onError: (e: Error) => setError(e.message),
  })

  const updateMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: Partial<FormData> }) => {
      const resp = await fetch(`${API}/projects/${projectId}/agent-configs/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      })
      if (!resp.ok) throw new Error(await resp.text())
      return resp.json()
    },
    onSuccess: () => {
      invalidate()
      setEditingId(null)
      setForm(EMPTY_FORM)
      setError("")
    },
    onError: (e: Error) => setError(e.message),
  })

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const resp = await fetch(`${API}/projects/${projectId}/agent-configs/${id}`, {
        method: "DELETE",
      })
      if (!resp.ok) throw new Error(await resp.text())
    },
    onSuccess: invalidate,
  })

  const startEdit = useCallback((config: AgentConfig) => {
    setEditingId(config.id)
    setAdding(false)
    setForm({
      alias: config.alias,
      solution_id: config.solution_id,
      biz_role_id: config.biz_role_id,
    })
    setError("")
  }, [])

  const startAdd = useCallback(() => {
    setEditingId(null)
    setAdding(true)
    setForm(EMPTY_FORM)
    setError("")
  }, [])

  const cancel = useCallback(() => {
    setEditingId(null)
    setAdding(false)
    setForm(EMPTY_FORM)
    setError("")
  }, [])

  const configs = configsQuery.data ?? []
  const solutions = solutionsQuery.data ?? []

  // Build solution name map for display
  const solutionNameMap = useMemo(
    () => Object.fromEntries(solutions.map((s) => [s.id, s.name])),
    [solutions],
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="mx-4 flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-3">
          <h2 className="text-sm font-semibold">智能体配置</h2>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {configsQuery.isLoading ? (
            <p className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">加载中...</p>
          ) : configs.length === 0 ? (
            <p className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">暂无智能体配置</p>
          ) : (
            <div className="space-y-2">
              {configs.map((config) =>
                editingId === config.id ? (
                  <AgentForm
                    key={config.id}
                    form={form}
                    setForm={setForm}
                    error={error}
                    saving={updateMutation.isPending}
                    onSave={() => updateMutation.mutate({ id: config.id, data: form })}
                    onCancel={cancel}
                    solutions={solutions}
                  />
                ) : (
                  <div
                    key={config.id}
                    className="group flex items-center gap-3 rounded-[8px] border border-[hsl(var(--border))] px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold">{config.alias || config.agent_key}</span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                        {config.solution_id ? (
                          <span className="rounded border border-[hsl(var(--border))] px-1 py-0.5">
                            {solutionNameMap[config.solution_id] ?? config.solution_id}
                          </span>
                        ) : (
                          <span className="rounded border border-[hsl(var(--border))] px-1 py-0.5">通用</span>
                        )}
                        {config.biz_role_id ? (
                          <span className="rounded border border-[hsl(var(--border))] px-1 py-0.5">
                            {config.biz_role_id}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                        title="编辑"
                        onClick={() => startEdit(config)}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]"
                        title="删除"
                        onClick={() => deleteMutation.mutate(config.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ),
              )}
            </div>
          )}

          {adding ? (
            <div className="mt-3">
              <AgentForm
                form={form}
                setForm={setForm}
                error={error}
                saving={createMutation.isPending}
                onSave={() => createMutation.mutate(form)}
                onCancel={cancel}
                solutions={solutions}
              />
            </div>
          ) : null}
        </div>

        {/* Footer */}
        {!adding && editingId === null ? (
          <div className="border-t border-[hsl(var(--border))] px-5 py-3">
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 px-3 py-1.5 text-xs font-semibold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
              onClick={startAdd}
            >
              <Plus size={14} />
              添加智能体
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

const selectClass =
  "w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs outline-none"

function AgentForm({
  form,
  setForm,
  error,
  saving,
  onSave,
  onCancel,
  solutions,
}: {
  form: FormData
  setForm: (f: FormData) => void
  error: string
  saving: boolean
  onSave: () => void
  onCancel: () => void
  solutions: Solution[]
}) {
  // Fetch biz roles for the selected solution
  const rolesQuery = useQuery({
    queryKey: ["solution-biz-roles", form.solution_id],
    queryFn: () => solutionsApi.fetchSolutionBizRoles(form.solution_id),
    enabled: !!form.solution_id,
  })
  const roles: BizRole[] = rolesQuery.data ?? []

  const handleSolutionChange = useCallback(
    (solutionId: string) => {
      setForm({ ...form, solution_id: solutionId, biz_role_id: "" })
    },
    [form, setForm],
  )

  return (
    <div className="space-y-2 rounded-[8px] border border-[hsl(var(--primary))]/30 bg-[hsl(var(--primary))]/5 p-3">
      <label className="block">
        <span className="mb-1 block text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">名称</span>
        <input
          className={selectClass}
          value={form.alias}
          onChange={(e) => setForm({ ...form, alias: e.target.value })}
          placeholder="如：需求分析智能体"
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="mb-1 block text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">Solution</span>
          <select
            className={selectClass}
            value={form.solution_id}
            onChange={(e) => handleSolutionChange(e.target.value)}
          >
            <option value="">无（通用智能体）</option>
            {solutions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">业务角色</span>
          <select
            className={selectClass}
            value={form.biz_role_id}
            onChange={(e) => setForm({ ...form, biz_role_id: e.target.value })}
            disabled={!form.solution_id}
          >
            <option value="">无</option>
            {roles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error ? <p className="text-xs text-[hsl(var(--swf-danger))]">{error}</p> : null}
      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          className="flex items-center gap-1 rounded-[8px] bg-[hsl(var(--primary))] px-2.5 py-1 text-xs font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50"
          disabled={saving || !form.alias.trim()}
          onClick={onSave}
        >
          <Check size={12} />
          保存
        </button>
        <button
          type="button"
          className="rounded-[8px] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
          onClick={onCancel}
        >
          取消
        </button>
      </div>
    </div>
  )
}
