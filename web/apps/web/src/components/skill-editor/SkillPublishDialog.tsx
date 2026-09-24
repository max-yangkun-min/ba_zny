import { listSkillOrgs, publishSkill } from "@/agent"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { useQuery } from "@tanstack/react-query"
import { Upload } from "lucide-react"
import { useState } from "react"
import { queryKeys } from "@/lib/query-keys"

/** 把当前技能编辑会话里的技能发布到某个组织。 */
export function SkillPublishDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const [org, setOrg] = useState("")
  const [publishing, setPublishing] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)

  const { data: orgsData } = useQuery({
    queryKey: queryKeys.skills.orgs,
    queryFn: () => listSkillOrgs(),
  })
  const orgs = orgsData?.orgs ?? []
  const orgOptions = orgsData?.org_options ?? orgs.map((id) => ({
    id,
    display_name: id,
    kind: "org" as const,
    is_mine: false,
  }))

  const handlePublish = async () => {
    if (!org) return
    setPublishing(true)
    setResult(null)
    try {
      const res = await publishSkill(sessionId, org)
      setResult({ success: true, message: `发布成功: ${res.skill_id}` })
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
      open={true}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="w-full max-w-md gap-0 rounded-2xl p-0"
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——选到一半的
        // 发布组织不该被意外关闭丢掉。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <DialogHeader className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold">发布技能</DialogTitle>
        </DialogHeader>

        <div className="px-5 py-4 space-y-4">
          <div>
            <label htmlFor="publish-org" className="block text-sm font-medium text-foreground mb-1.5">
              组织
            </label>
            <Select value={org} onValueChange={setOrg}>
              <SelectTrigger
                id="publish-org"
                className="h-auto w-full rounded-md border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring dark:bg-background dark:hover:bg-background"
              >
                <SelectValue placeholder="选择组织..." />
              </SelectTrigger>
              <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                {orgOptions.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.display_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {result && (
            <div className={`rounded-md px-3 py-2 text-sm ${
              result.success
                ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                : "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
            }`}>
              {result.message}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={publishing}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handlePublish}
            disabled={publishing || !org}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm disabled:opacity-50 bg-primary text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            <Upload size={14} />
            {publishing ? "发布中..." : "确认发布"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
