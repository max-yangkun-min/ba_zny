import type { sessionsApi } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { FileText, Layout, Loader2, PenTool, Search, Wrench } from "lucide-react"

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
  type TabKey = "messages" | "skills" | "scenario"
  const hasScenario = preview.scenario != null

  const tabs: { key: TabKey; label: string; icon: React.ReactNode; count?: number }[] = [
    { key: "messages", label: "用户消息", icon: <FileText size={12} />, count: preview.user_messages.length },
    { key: "skills", label: "涉及 Skill", icon: <Wrench size={12} />, count: preview.skills.length },
  ]
  if (hasScenario) {
    tabs.push({ key: "scenario", label: "关联场景", icon: <Layout size={12} /> })
  }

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

          {/* 关联场景 */}
          {preview.scenario && (
            <TabsContent value="scenario">
            <div className="space-y-3">
              <div className="rounded-lg border border-border bg-muted/50 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Layout size={14} className="shrink-0 text-[hsl(var(--swf-warning))]" />
                  <span className="text-sm font-semibold text-foreground">
                    {preview.scenario.scenario?.name || "未命名场景"}
                  </span>
                </div>

                {preview.scenario.generated_at && (
                  <p className="mt-1.5 pl-6 text-[10px] text-muted-foreground">
                    生成时间: {new Date(preview.scenario.generated_at).toLocaleString()}
                  </p>
                )}
              </div>

              {/* 场景关联技能 */}
              {preview.scenario.skills && preview.scenario.skills.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Wrench size={12} />
                    关联技能
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {preview.scenario.skills.map((s) => (
                      <span
                        key={s}
                        className="inline-block rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] text-muted-foreground"
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 预览地址 */}
              {preview.scenario.preview_urls && preview.scenario.preview_urls.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Search size={12} />
                    预览地址
                  </div>
                  <div className="space-y-1">
                    {preview.scenario.preview_urls.map((url) => (
                      <div
                        key={url}
                        className="truncate rounded border border-border bg-muted px-2 py-1 font-mono text-[10px] text-muted-foreground"
                        title={url}
                      >
                        {url}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 初始化脚本 */}
              {preview.scenario.init_script && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <PenTool size={12} />
                    初始化脚本
                  </div>
                  <pre className="rounded-lg bg-muted px-3 py-2 font-mono text-[10px] text-foreground leading-relaxed overflow-x-auto">
                    {preview.scenario.init_script}
                  </pre>
                </div>
              )}
            </div>
            </TabsContent>
          )}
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
