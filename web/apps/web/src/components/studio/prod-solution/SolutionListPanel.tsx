import type { ProdSolution } from "@/agent"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Play, Plus, Trash2, X } from "lucide-react"
import { useRef, useState } from "react"

export interface CreateProdSolutionRequest {
  name: string
  description?: string
  flow_ai_assist: boolean
  architecture_ai_assist: boolean
  files?: File[]
}

export function SolutionListPanel({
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
  onCreate: (request: CreateProdSolutionRequest) => void
  onDelete: (solutionId: string) => void
  onSelect: (solutionId: string) => void
}) {
  const [showDialog, setShowDialog] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [flowAiAssist, setFlowAiAssist] = useState(false)
  const [architectureAiAssist, setArchitectureAiAssist] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const handleCreate = () => {
    if (!name.trim()) return
    onCreate({
      name: name.trim(),
      description: description.trim() || undefined,
      flow_ai_assist: flowAiAssist,
      architecture_ai_assist: architectureAiAssist,
      files: uploadedFiles.length > 0 ? uploadedFiles : undefined,
    })
    setShowDialog(false)
    setName("")
    setDescription("")
    setFlowAiAssist(false)
    setArchitectureAiAssist(false)
    setUploadedFiles([])
  }

  return (
    <section className="min-h-0 overflow-y-auto bg-card p-4">
      <div>
        <div className="mb-4 flex items-center justify-between">
          <div>
            <div className="text-base font-semibold">拓扑列表</div>
          </div>
          <button
            className="inline-flex items-center gap-2 rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground"
            disabled={creating}
            onClick={() => setShowDialog(true)}
            type="button"
          >
            <Plus className="h-4 w-4" />
            {creating ? "创建中..." : "新建方案"}
          </button>
        </div>

        {loading ? (
          <div className="text-sm text-muted-foreground">加载中...</div>
        ) : solutions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-6 text-sm text-muted-foreground">
            还没有方案，点击"新建方案"开始。
          </div>
        ) : (
          <div className="space-y-2">
            {solutions.map((solution) => (
              <div
                className={`group relative rounded-lg border p-3 ${
                  selectedId === solution.id
                    ? "border-primary bg-muted/35"
                    : "border-border bg-card"
                }`}
                key={solution.id}
              >
                <button className="block w-full text-left" onClick={() => onSelect(solution.id)} type="button">
                  <div className="truncate text-sm font-semibold">{solution.name}</div>
                  <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                    {solution.description || "暂无说明"}
                  </div>
                </button>
                <div className="mt-2 flex items-center justify-between opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover:opacity-100">
                  <button
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted"
                    onClick={() => {}}
                    title="开始"
                    type="button"
                  >
                    <Play className="h-3.5 w-3.5" />
                  </button>
                  <button
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted"
                    disabled={deleting}
                    onClick={async () => {
                      const confirmed = await confirm({
                        title: `确认删除方案「${solution.name}」吗？`,
                        confirmText: "删除",
                        destructive: true,
                      })
                      if (!confirmed) return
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

      <Dialog open={showDialog} onOpenChange={setShowDialog}>
        <DialogContent
          showCloseButton={false}
          className="w-full max-w-lg p-5"
          // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
          // 方案信息不该被意外关闭丢掉。
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="flex items-center justify-between">
            <DialogTitle className="text-lg font-medium">新建方案</DialogTitle>
            <button
              type="button"
              className="rounded-md p-1 text-muted-foreground hover:bg-muted"
              onClick={() => setShowDialog(false)}
            >
              <X size={16} />
            </button>
          </div>
          <div className="mt-4 space-y-3">
              <div>
                <span className="mb-1 block text-sm">方案名称</span>
                <input
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：订单审批流程"
                />
              </div>
              <div>
                <span className="mb-1 block text-sm">业务描述</span>
                <textarea
                  rows={3}
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述方案的业务场景和目标"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="ai-assist"
                  checked={flowAiAssist}
                  onChange={(e) => setFlowAiAssist(e.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
                <label htmlFor="ai-assist" className="cursor-pointer text-sm">自动生成流程(AI辅助)</label>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="architecture-ai-assist"
                  checked={architectureAiAssist}
                  onChange={(e) => setArchitectureAiAssist(e.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
                <label htmlFor="architecture-ai-assist" className="cursor-pointer text-sm">
                  自动生成架构(AI辅助)
                </label>
              </div>
              <div>
                <span className="mb-1 block text-sm">上传参考资料（可选）</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="rounded-md border border-border px-3 py-2 text-sm"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    选择文件
                  </button>
                  <span className="text-xs text-muted-foreground">上传到会话临时区供 AI 参考</span>
                </div>
                {uploadedFiles.length > 0 ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    已选择：{uploadedFiles.map((f) => f.name).join("、")}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">未选择文件</p>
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
                className="rounded-md border border-border px-4 py-2 text-sm"
                onClick={() => setShowDialog(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
                disabled={!name.trim() || creating}
                onClick={handleCreate}
              >
                {creating ? "创建中..." : "确认创建"}
              </button>
            </div>
        </DialogContent>
      </Dialog>
      {confirmDialog}
    </section>
  )
}
