import { cn } from "@/lib/utils"
import type { sessionsApi } from "@/agent"
import { FileText, Layout, Loader2, PenTool, Search, Wrench } from "lucide-react"
import { useState } from "react"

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
  const [activeTab, setActiveTab] = useState<TabKey>("messages")

  const tabs: { key: TabKey; label: string; icon: React.ReactNode; count?: number }[] = [
    { key: "messages", label: "用户消息", icon: <FileText size={12} />, count: preview.user_messages.length },
    { key: "skills", label: "涉及 Skill", icon: <Wrench size={12} />, count: preview.skills.length },
  ]
  if (hasScenario) {
    tabs.push({ key: "scenario", label: "关联场景", icon: <Layout size={12} /> })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onCancel}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel()
      }}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">
            导入会话预览
          </h3>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            {fileName} · {preview.turn_count} 轮对话
          </p>
        </div>

        {/* Tab 栏 */}
        <div className="flex border-b border-[hsl(var(--border))]">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium transition-colors",
                activeTab === tab.key
                  ? "border-b-2 border-[hsl(var(--primary))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
            >
              {tab.icon}
              {tab.label}
              {tab.count != null && tab.count > 0 && (
                <span className="rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                  {tab.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Tab 内容 */}
        <div className="max-h-[min(50vh,20rem)] overflow-y-auto px-5 py-4">
          {/* 用户消息 */}
          {activeTab === "messages" && (
            preview.user_messages.length > 0 ? (
              <div className="space-y-1.5">
                {preview.user_messages.map((msg, i) => (
                  <div
                    key={i}
                    className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 text-xs text-[hsl(var(--foreground))] leading-relaxed"
                  >
                    {msg}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                未检测到用户消息
              </div>
            )
          )}

          {/* 涉及 Skill */}
          {activeTab === "skills" && (
            preview.skills.length > 0 ? (
              <div className="space-y-2">
                {preview.skills.map((skill) => (
                  <div
                    key={skill.path}
                    className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <Wrench size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                      <span className="text-xs font-medium text-[hsl(var(--foreground))]">{skill.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{skill.path}</span>
                    </div>
                    {skill.description && (
                      <p className="mt-1.5 pl-5 text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                        {skill.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                未检测到技能
              </div>
            )
          )}

          {/* 关联场景 */}
          {activeTab === "scenario" && preview.scenario && (
            <div className="space-y-3">
              <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Layout size={14} className="shrink-0 text-[hsl(var(--swf-warning))]" />
                  <span className="text-sm font-semibold text-[hsl(var(--foreground))]">
                    {preview.scenario.scenario?.name || "未命名场景"}
                  </span>
                </div>

                {preview.scenario.generated_at && (
                  <p className="mt-1.5 pl-6 text-[10px] text-[hsl(var(--muted-foreground))]">
                    生成时间: {new Date(preview.scenario.generated_at).toLocaleString()}
                  </p>
                )}
              </div>

              {/* 场景关联技能 */}
              {preview.scenario.skills && preview.scenario.skills.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <Wrench size={12} />
                    关联技能
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {preview.scenario.skills.map((s) => (
                      <span
                        key={s}
                        className="inline-block rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]"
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
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <Search size={12} />
                    预览地址
                  </div>
                  <div className="space-y-1">
                    {preview.scenario.preview_urls.map((url) => (
                      <div
                        key={url}
                        className="truncate rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1 font-mono text-[10px] text-[hsl(var(--muted-foreground))]"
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
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <PenTool size={12} />
                    初始化脚本
                  </div>
                  <pre className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 font-mono text-[10px] text-[hsl(var(--foreground))] leading-relaxed overflow-x-auto">
                    {preview.scenario.init_script}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={importing}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={importing}
            className="flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {importing && <Loader2 size={14} className="animate-spin" />}
            确认导入
          </button>
        </div>
      </div>
    </div>
  )
}
