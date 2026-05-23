import { softwareFactoryApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Download, Pencil, Trash2, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"

export function SoftwareFactoryPage() {
  const queryClient = useQueryClient()
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [uploadFiles, setUploadFiles] = useState<File[]>([])
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const importFileInputRef = useRef<HTMLInputElement>(null)

  const softwareQuery = useQuery({
    queryKey: ["software-factory", "software"],
    queryFn: () => softwareFactoryApi.listSoftware(),
  })

  const createMutation = useMutation({
    mutationFn: async (payload: Parameters<typeof softwareFactoryApi.createSoftware>[0]) => {
      const created = await softwareFactoryApi.createSoftware(payload)
      if (uploadFiles.length > 0) {
        await softwareFactoryApi.uploadSoftwareDocuments(created.id, uploadFiles)
      }
      return created
    },
    onSuccess: (created) => {
      setShowCreateDialog(false)
      setName("")
      setDescription("")
      setUploadFiles([])
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software"] })
      window.location.href = `/factory/${created.id}/board`
    },
  })

  const canSubmit = useMemo(() => name.trim().length > 0 && !createMutation.isPending, [name, createMutation.isPending])
  const deleteMutation = useMutation({
    mutationFn: (softwareId: number) => softwareFactoryApi.deleteSoftware(softwareId),
    onSuccess: () => {
      setPendingDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software"] })
    },
  })
  const updateMutation = useMutation({
    mutationFn: (payload: { id: number; name: string; description: string }) =>
      softwareFactoryApi.updateSoftware(payload.id, { name: payload.name, description: payload.description }),
    onSuccess: () => {
      setEditingId(null)
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software"] })
    },
  })
  const importMutation = useMutation({
    mutationFn: (file: File) => softwareFactoryApi.importFactory(file),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software"] })
      window.location.href = `/factory/${result.software_id}/board`
    },
  })

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="w-full px-6 py-8">
        <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] pb-4">
          <div>
            <h1 className="text-2xl font-semibold">软件工厂</h1>
            <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
              一站式软件开发全流程
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="shrink-0 rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm font-medium hover:bg-[hsl(var(--muted))]"
              disabled={importMutation.isPending}
              onClick={() => importFileInputRef.current?.click()}
            >
              {importMutation.isPending ? "导入中..." : "导入项目"}
            </button>
            <button
              type="button"
              className="shrink-0 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
              onClick={() => setShowCreateDialog(true)}
            >
              + 新建项目
            </button>
          </div>
        </div>

        <section className="mt-8">
          {softwareQuery.isLoading ? <p className="mt-3 text-sm text-[hsl(var(--muted-foreground))]">加载中...</p> : null}
          {softwareQuery.isError ? (
            <p className="mt-3 text-sm text-red-500">加载失败，请稍后重试。</p>
          ) : null}
          {!softwareQuery.isLoading && (softwareQuery.data ?? []).length === 0 ? (
            <p className="mt-3 text-sm text-[hsl(var(--muted-foreground))]">还没有软件项目，先创建一个。</p>
          ) : null}

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {(softwareQuery.data ?? []).map((software) => (
              <div
                key={software.id}

                className="group relative cursor-pointer overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 transition-shadow hover:shadow-md"
                onClick={() => {
                  window.open(`/factory/${software.id}`, "_blank", "noopener,noreferrer")
                }}
                onKeyDown={(e) => { if (e.key === "Enter") window.open(`/factory/${software.id}`, "_blank", "noopener,noreferrer") }}
              >
                <div
                  className="pointer-events-none absolute inset-0 opacity-60"
                  style={{
                    backgroundImage:
                      "radial-gradient(circle at 90% 10%, rgba(56, 189, 248, 0.16), transparent 44%), radial-gradient(circle at 10% 90%, rgba(167, 139, 250, 0.18), transparent 42%), linear-gradient(135deg, rgba(2, 6, 23, 0.02), rgba(2, 6, 23, 0.06))",
                  }}
                />
                <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(255,255,255,0.5),rgba(255,255,255,0.72))]" />
                <div className="mb-2 flex items-start justify-between gap-2">
                  <p className="relative z-10 min-w-0 flex-1 text-sm font-semibold">{software.name}</p>
                  <div className="relative z-10 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={(event) => {
                        event.stopPropagation()
                        setEditingId(software.id)
                        setEditName(software.name)
                        setEditDescription(software.description)
                      }}
                      title="编辑项目"
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={(event) => {
                        event.stopPropagation()
                        window.location.href = softwareFactoryApi.getFactoryExportUrl(software.id)
                      }}
                      title="导出项目"
                    >
                      <Download size={14} />
                    </button>
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={(event) => {
                        event.stopPropagation()
                        setPendingDeleteId(software.id)
                      }}
                      title="删除项目"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                {software.description ? (
                  <p className="relative z-10 mt-1 line-clamp-2 text-sm text-[hsl(var(--muted-foreground))]">{software.description}</p>
                ) : null}
              </div>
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
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                onClick={() => setShowCreateDialog(false)}
                title="关闭"
              >
                <X size={16} />
              </button>
            </div>

            <div className="mt-4 grid gap-4">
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
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="例如：面向法务团队的合同草拟与审阅"
                />
              </label>
            </div>

            <div className="mt-4">
              <span className="mb-1 block text-sm">上传项目资料（可选）</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  上传文件
                </button>
                <span className="text-xs text-[hsl(var(--muted-foreground))]">上传项目资料</span>
              </div>
              {uploadFiles.length > 0 ? (
                <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                  已选择：{uploadFiles.map((file) => file.name).join("、")}
                </p>
              ) : (
                <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">未选择文件</p>
              )}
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
                  })
                }
              >
                {createMutation.isPending ? "创建中..." : "确认创建"}
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? [])
                setUploadFiles(files)
              }}
            />
          </div>
        </div>
      ) : null}

      {editingId !== null ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-md rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-medium">编辑项目</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setEditingId(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 grid gap-4">
              <label className="block">
                <span className="mb-1 block text-sm">软件名称</span>
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                />
              </label>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm"
                onClick={() => setEditingId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={!editName.trim() || updateMutation.isPending}
                onClick={() => updateMutation.mutate({ id: editingId, name: editName.trim(), description: editDescription.trim() })}
              >
                {updateMutation.isPending ? "保存中..." : "保存"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pendingDeleteId !== null ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <div className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 shadow-2xl">
            <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">确认删除项目</h3>
            <p className="mt-2 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
              删除后将移除该项目及其模块记录，此操作不可撤销。
            </p>
            <div className="mt-6 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                onClick={() => setPendingDeleteId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-lg bg-[hsl(var(--destructive))] px-4 py-2 text-sm font-medium text-[hsl(var(--destructive-foreground))] shadow-sm transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(pendingDeleteId)}
              >
                {deleteMutation.isPending ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <input
        ref={importFileInputRef}
        type="file"
        accept=".zip"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) importMutation.mutate(file)
          event.target.value = ""
        }}
      />
    </div>
  )
}
