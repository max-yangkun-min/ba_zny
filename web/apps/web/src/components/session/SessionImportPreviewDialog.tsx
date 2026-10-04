import type { sessionsApi } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { FileText, Loader2, Wrench } from "lucide-react"

export function ImportPreviewDialog({
  fileName,
  preview,
  importing,
  onConfirm,
  onCancel,
}: {
  fileName: string
  preview: sessionsApi.ImportPreview
  importing: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  type TabKey = "messages" | "skills"

  const tabs: { key: TabKey; label: string; icon: React.ReactNode; count?: number }[] = [
    { key: "messages", label: "用户消息", icon: <FileText size={12} />, count: preview.user_messages.length },
    { key: "skills", label: "涉及 Skill", icon: <Wrench size={12} />, count: preview.skills.length },
  ]
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogContent className="max-w-lg gap-0 p-0">
        <div className="border-b border-border px-5 py-4">
          <DialogTitle className="text-base font-semibold text-foreground">
            导入会话预览
          </DialogTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            {fileName} · {preview.turn_count} 轮对话
          </p>
        </div>

        <Tabs defaultValue={"messages" satisfies TabKey}>
        {/* Tab 栏 */}
        <TabsList className="flex border-b border-border">
          {tabs.map((tab) => (
            <TabsTrigger
              key={tab.key}
              value={tab.key}
              className="flex flex-1 items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground data-[state=active]:border-b-2 data-[state=active]:border-primary data-[state=active]:text-foreground"
            >
              {tab.icon}
              {tab.label}
              {tab.count != null && tab.count > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                  {tab.count}
                </span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>

        {/* Tab 内容 */}
        <div className="max-h-[min(50vh,20rem)] overflow-y-auto px-5 py-4">
          {/* 用户消息 */}
          <TabsContent value="messages">
            {preview.user_messages.length > 0 ? (
              <div className="space-y-1.5">
                {preview.user_messages.map((msg, i) => (
                  <div
                    key={i}
                    className="rounded-lg bg-muted px-3 py-2 text-xs text-foreground leading-relaxed"
                  >
                    {msg}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-muted-foreground">
                未检测到用户消息
              </div>
            )}
          </TabsContent>

          {/* 涉及 Skill */}
          <TabsContent value="skills">
            {preview.skills.length > 0 ? (
              <div className="space-y-2">
                {preview.skills.map((skill) => (
                  <div
                    key={skill.path}
                    className="rounded-lg border border-border bg-muted/50 px-3 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <Wrench size={12} className="shrink-0 text-muted-foreground" />
                      <span className="text-xs font-medium text-foreground">{skill.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-muted-foreground">{skill.path}</span>
                    </div>
                    {skill.description && (
                      <p className="mt-1.5 pl-5 text-[11px] leading-relaxed text-muted-foreground">
                        {skill.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-muted-foreground">
                未检测到技能
              </div>
            )}
          </TabsContent>

        </div>
        </Tabs>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onCancel}
            disabled={importing}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            disabled={importing}
            className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {importing && <Loader2 size={14} className="animate-spin" />}
            确认导入
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
