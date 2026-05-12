import { softwareFactoryApi } from "@agent/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo, useState } from "react"
import { Link } from "wouter"

export function SoftwareFactoryPage() {
  const queryClient = useQueryClient()
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [enableUiDesign, setEnableUiDesign] = useState(true)
  const [enableTechnicalDesign, setEnableTechnicalDesign] = useState(true)
  const [enableWorkSplit, setEnableWorkSplit] = useState(true)

  const softwareQuery = useQuery({
    queryKey: ["software-factory", "software"],
    queryFn: () => softwareFactoryApi.listSoftware(),
  })

  const createMutation = useMutation({
    mutationFn: softwareFactoryApi.createSoftware,
    onSuccess: () => {
      setShowCreateDialog(false)
      setName("")
      setDescription("")
      setEnableUiDesign(true)
      setEnableTechnicalDesign(true)
      setEnableWorkSplit(true)
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software"] })
    },
  })

  const canSubmit = useMemo(() => name.trim().length > 0 && !createMutation.isPending, [name, createMutation.isPending])

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="mx-auto w-full max-w-6xl px-6 py-8">
        <h1 className="text-2xl font-semibold">软件工厂首页</h1>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
          创建一个软件后，将自动生成模块流程。需求讨论模块与 Coding 模块始终启用。
        </p>

        <section className="mt-6">
          <button
            type="button"
            className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))]"
            onClick={() => setShowCreateDialog(true)}
          >
            新建【软件开发】项目
          </button>
        </section>

        <section className="mt-8">
          <h2 className="text-lg font-medium">已有项目</h2>
          {softwareQuery.isLoading ? <p className="mt-3 text-sm text-[hsl(var(--muted-foreground))]">加载中...</p> : null}
          {softwareQuery.isError ? (
            <p className="mt-3 text-sm text-red-500">加载失败，请稍后重试。</p>
          ) : null}
          {!softwareQuery.isLoading && (softwareQuery.data ?? []).length === 0 ? (
            <p className="mt-3 text-sm text-[hsl(var(--muted-foreground))]">还没有软件项目，先创建一个。</p>
          ) : null}

          <div className="mt-4 space-y-5">
            {(softwareQuery.data ?? []).map((software) => (
              <Link
                key={software.id}
                href={`/factory/${software.id}`}
                className="block rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 transition-colors hover:bg-[hsl(var(--muted))]"
              >
                <h3 className="text-base font-semibold">{software.name}</h3>
                {software.description ? (
                  <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">{software.description}</p>
                ) : null}
                <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">创建时间：{software.created_at}</p>
                <p className="mt-3 text-sm text-[hsl(var(--muted-foreground))]">点击查看模块流程详情</p>
              </Link>
            ))}
          </div>
        </section>
      </div>

      {showCreateDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-2xl rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">新建软件开发项目</h2>
              <button
                type="button"
                className="rounded-md px-2 py-1 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowCreateDialog(false)}
              >
                关闭
              </button>
            </div>

            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-sm">软件名称</span>
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="例如：合同审阅助手"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-sm">业务描述（可选）</span>
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="例如：面向法务团队的合同草拟与审阅"
                />
              </label>
            </div>

            <div className="mt-4 flex flex-wrap gap-4 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={enableUiDesign}
                  onChange={(event) => setEnableUiDesign(event.target.checked)}
                />
                UI设计模块
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={enableTechnicalDesign}
                  onChange={(event) => setEnableTechnicalDesign(event.target.checked)}
                />
                技术设计模块
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={enableWorkSplit}
                  onChange={(event) => setEnableWorkSplit(event.target.checked)}
                />
                分工模块
              </label>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm"
                onClick={() => setShowCreateDialog(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={!canSubmit}
                onClick={() =>
                  createMutation.mutate({
                    name: name.trim(),
                    description: description.trim(),
                    enable_ui_design: enableUiDesign,
                    enable_technical_design: enableTechnicalDesign,
                    enable_work_split: enableWorkSplit,
                  })
                }
              >
                {createMutation.isPending ? "创建中..." : "确认创建"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
