import { Upload, X } from "lucide-react"
import { useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { apiFetchResponse, listSkillOrgs, solutionsApi } from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"

type SolutionPublishDialogProps = {
  sessionId: string
  onClose: () => void
}

type SolutionInfo = {
  solution_id?: string
  solution_name?: string
  solution_version?: string
}

export function SolutionPublishDialog({ sessionId, onClose }: SolutionPublishDialogProps) {
  const [org, setOrg] = useState("")
  const [name, setName] = useState("")
  const [overwrite, setOverwrite] = useState(true)
  const [publishing, setPublishing] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)

  const { data: orgsData } = useQuery({
    queryKey: ["skill-orgs"],
    queryFn: () => listSkillOrgs(),
  })
  const orgs = orgsData?.orgs ?? []

  // 拉 solution.yaml 的 id/name/version 当默认值
  const { data: info } = useQuery({
    queryKey: ["sessions", sessionId, "solution-info"],
    queryFn: async () => {
      const res = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-info`,
      )
      if (!res.ok) throw new Error("读取方案信息失败")
      return (await res.json()) as SolutionInfo
    },
  })

  useEffect(() => {
    // 默认值必须是 ASCII slug(下框 hint 明确说只接受英文/数字/._-)。
    // solution_name 是中文/带空格时,默认填它会被后端 400 拒掉,
    // 退到 solution_id(slug 形式)才安全。display name 当作只读上下文展示。
    if (!name && info?.solution_id) {
      setName(info.solution_id.split("/").at(-1) ?? "")
    }
  }, [info?.solution_id, name])

  const handlePublish = async () => {
    if (!org || !name) return
    setPublishing(true)
    setResult(null)
    try {
      const res = await solutionsApi.publishSolution(sessionId, org, name, overwrite)
      setResult({ success: true, message: `发布成功：${res.solution_id}` })
    } catch (error) {
      setResult({
        success: false,
        message: error instanceof Error ? error.message : "发布失败",
      })
    } finally {
      setPublishing(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="w-full max-w-md gap-0 p-0"
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
        // 组织/名称不该被意外关闭丢掉。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
          <DialogTitle className="text-base font-semibold text-[hsl(var(--foreground))]">发布到商店</DialogTitle>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div>
            <label htmlFor="publish-org" className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1.5">
              组织
            </label>
            <select
              id="publish-org"
              value={org}
              onChange={(e) => setOrg(e.target.value)}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            >
              <option value="">选择组织...</option>
              {orgs.map((id) => (
                <option key={id} value={id}>{id}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="publish-name" className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1.5">
              Solution 名称
            </label>
            <input
              id="publish-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 contract-review"
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            />
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              只能使用英文、数字、._-，且以字母或数字开头
            </p>
          </div>

          <label className="flex items-center gap-2 text-sm text-[hsl(var(--foreground))]">
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
              className="h-4 w-4 rounded border-[hsl(var(--border))]"
            />
            覆盖已存在的同名版本
          </label>

          {result && (
            <div className={`rounded-md px-3 py-2 text-sm ${
              result.success
                ? "bg-emerald-500/10 text-emerald-400"
                : "bg-red-500/10 text-red-400"
            }`}>
              {result.message}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={publishing}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handlePublish}
            disabled={publishing || !org || !name}
            className="flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
          >
            <Upload size={14} />
            {publishing ? "发布中..." : "确认发布"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
