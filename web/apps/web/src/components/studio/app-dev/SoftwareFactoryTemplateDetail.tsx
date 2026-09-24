import { appDevTemplatesApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { CheckCircle2, ChevronRight, FileText, Image as ImageIcon, MessageSquare, Play } from "lucide-react"
import { useMemo, useState } from "react"
import {
  capabilityLabel,
  difficultyLabel,
  type FactoryTemplate,
  formatMinutes,
} from "./factory-templates"

export function SoftwareFactoryTemplateNotFound({
  templateId,
  onBack,
}: {
  templateId: string
  onBack: () => void
}) {
  return (
    <section className="grid min-h-full place-items-center bg-background px-6 py-16">
      <div className="max-w-lg rounded-[12px] border border-border bg-card p-8 text-center">
        <FileText size={32} className="mx-auto text-muted-foreground" />
        <h1 className="mt-4 text-xl font-semibold text-foreground">模板不存在或已下架</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          无法找到模板“{templateId}”。你可以返回模板中心选择其他模板。
        </p>
        <button
          type="button"
          onClick={onBack}
          className="mt-6 inline-flex h-9 items-center rounded-[8px] bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]"
        >
          返回模板中心
        </button>
      </div>
    </section>
  )
}

type TemplateMediaItem = {
  kind: "video" | "image"
  key: string
  url: string
  title?: string
  description?: string
  poster?: string
}

export function SoftwareFactoryTemplateDetail({
  template,
  onBack,
  onUseTemplate,
}: {
  template: FactoryTemplate
  onBack: () => void
  onUseTemplate: (template: FactoryTemplate) => void
}) {
  const detailQuery = useQuery({
    queryKey: queryKeys.appDev.templateDetail(template.id),
    queryFn: () => appDevTemplatesApi.get(template.id),
    staleTime: 5 * 60 * 1000,
  })
  const detail = detailQuery.data
  const demoVideo = detail?.media.demo_video
  // 演示视频是少数派——绝大多数模板只有封面和截图，所以预览区以图为主，视频只是排在
  // 第一位的一项。全都没有时才显示占位。
  const mediaItems = useMemo<TemplateMediaItem[]>(() => {
    const items: TemplateMediaItem[] = []
    const seen = new Set<string>()
    const toUrl = (path: string) => appDevTemplatesApi.getMediaUrl(template.id, path)
    const pushImage = (path: string | null | undefined, title?: string | null) => {
      if (!path || seen.has(path)) return
      seen.add(path)
      items.push({ kind: "image", key: path, url: toUrl(path), title: title ?? undefined })
    }
    if (demoVideo?.path) {
      items.push({
        kind: "video",
        key: demoVideo.path,
        url: toUrl(demoVideo.path),
        title: demoVideo.title ?? undefined,
        description: demoVideo.description ?? undefined,
        poster: demoVideo.poster ? toUrl(demoVideo.poster) : template.coverUrl,
      })
    }
    pushImage(detail?.media.cover?.path, detail?.media.cover?.alt)
    for (const screenshot of detail?.media.screenshots ?? []) {
      pushImage(screenshot.path, screenshot.title)
    }
    // 详情接口失败时仍能显示列表页那张封面，而不是空白预览区。
    if (items.length === 0 && template.coverUrl) {
      items.push({ kind: "image", key: "summary-cover", url: template.coverUrl })
    }
    return items
  }, [demoVideo, detail, template.coverUrl, template.id])
  const [activeMediaKey, setActiveMediaKey] = useState<string | null>(null)
  const activeMedia = mediaItems.find((item) => item.key === activeMediaKey) ?? mediaItems[0]
  const included = detail?.included.length ? detail.included : template.included
  const usageSteps = detail?.usage_steps.length
    ? detail.usage_steps
    : [
        { step: 1, title: "描述需求", description: "用一句话说清你想要什么，越具体越好。" },
        { step: 2, title: "智能体生成", description: "基于模板骨架，自动补齐页面与逻辑。" },
        { step: 3, title: "微调上线", description: "让智能体继续修改，满意后一键部署。" },
      ]
  const capabilities = detail?.capabilities ?? []
  const agents = detail?.agents ?? []
  const outputs = detail?.outputs ?? []
  const description = detail?.description || template.descBody
  const difficulty = difficultyLabel(detail?.meta.difficulty ?? template.difficulty)
  const estimatedMinutes = formatMinutes(detail?.meta.estimated_minutes ?? template.estimatedMinutes)
  const detailStack = detail?.meta.stack.length ? detail.meta.stack.join(" + ") : template.stack
  const detailFit = detail?.meta.fit.length ? detail.meta.fit.slice(0, 3).join(" / ") : template.fit

  return (
    <section className="mx-auto max-w-[1080px] px-6 pb-[90px] pt-[26px]">
        <button
          type="button"
          onClick={onBack}
          className="mb-[22px] inline-flex h-[34px] items-center gap-1.5 rounded-[8px] border border-border bg-card pl-2 pr-3 text-[13px] font-medium text-muted-foreground hover:border-input hover:text-foreground"
        >
          <ChevronRight size={14} className="rotate-180" />
          返回模板
        </button>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-4">
            <span className="grid h-[52px] w-[52px] shrink-0 place-items-center rounded-[12px] bg-muted text-[22px] font-semibold text-foreground">
              {template.badge}
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[26px] font-semibold tracking-[-0.015em] text-foreground">{detail?.title ?? template.title}</h1>
                <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-foreground">
                  {template.catLabel}
                </span>
              </div>
              <p className="mt-1 max-w-[640px] text-[15px] leading-[1.6] text-muted-foreground">{detail?.summary || template.descLead}</p>
            </div>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-stretch gap-6">
          <div className="min-w-[340px] flex-1">
            {activeMedia ? (
              <div className="overflow-hidden rounded-[12px] border border-border bg-muted/40">
                {activeMedia.kind === "video" ? (
                  <video
                    className="aspect-video w-full bg-black object-contain"
                    autoPlay
                    muted
                    playsInline
                    controls
                    preload="metadata"
                    poster={activeMedia.poster}
                    src={activeMedia.url}
                  >
                    <track kind="captions" />
                  </video>
                ) : (
                  <img
                    src={activeMedia.url}
                    alt={activeMedia.title ?? `${template.title}预览图`}
                    className="aspect-video w-full bg-muted/40 object-contain"
                  />
                )}
                {activeMedia.title || activeMedia.description ? (
                  <div className="border-t border-border bg-card px-4 py-3">
                    {activeMedia.title ? <p className="text-sm font-semibold text-foreground">{activeMedia.title}</p> : null}
                    {activeMedia.description ? (
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">{activeMedia.description}</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-3.5 overflow-hidden rounded-[12px] border border-dashed border-border bg-muted">
                <span className="grid h-[58px] w-[58px] place-items-center rounded-full border border-border bg-card text-muted-foreground">
                  <ImageIcon size={22} />
                </span>
                <div className="text-center">
                  <p className="font-mono text-[13px] font-semibold tracking-[0.04em] text-muted-foreground">{detailQuery.isLoading ? "正在加载预览素材" : "暂无预览图"}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{detailQuery.isLoading ? "请稍候" : "该模板还没有上传截图"}</p>
                </div>
              </div>
            )}
            {mediaItems.length > 1 ? (
              <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4">
                {mediaItems.map((item) => {
                  const selected = item.key === activeMedia?.key
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setActiveMediaKey(item.key)}
                      title={item.title}
                      aria-current={selected}
                      className={`overflow-hidden rounded-[12px] border bg-card text-left ${selected ? "border-foreground" : "border-border hover:border-[hsl(var(--swf-border-strong))]"}`}
                    >
                      {item.kind === "video" ? (
                        <span className="grid h-16 w-full place-items-center bg-black text-white">
                          <Play size={18} />
                        </span>
                      ) : (
                        <img
                          src={item.url}
                          alt={item.title ?? `${template.title}截图`}
                          loading="lazy"
                          className="h-16 w-full object-cover object-top"
                        />
                      )}
                      {item.title ? (
                        <span className="block truncate px-2 py-1.5 text-center text-[11px] font-medium text-muted-foreground">
                          {item.title}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>

          <aside className="w-full shrink-0 lg:w-[300px]">
            <div className="flex h-full flex-col rounded-[12px] border border-border bg-card p-5">
              <button
                type="button"
                onClick={() => onUseTemplate(template)}
                className="inline-flex h-11 w-full items-center justify-center rounded-[12px] bg-primary text-[14.5px] font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]"
              >
                用此模板创建
              </button>
              <div className="mt-[18px] space-y-3 border-t border-border pt-[18px] text-[13px]">
                <TemplateInfoRow label="类型" value={detail?.category.label ?? template.catLabel} />
                <TemplateInfoRow label="技术栈" value={detailStack} />
                <TemplateInfoRow label="适合" value={detailFit} />
                {difficulty ? <TemplateInfoRow label="难度" value={difficulty} /> : null}
                {estimatedMinutes ? <TemplateInfoRow label="预计耗时" value={estimatedMinutes} /> : null}
              </div>
            </div>
          </aside>
        </div>

        <div className="mt-[34px] flex flex-wrap items-start gap-10">
          <div className="min-w-[320px] flex-1">
            <h2 className="text-[17px] font-semibold text-foreground">这个模板能做什么</h2>
            <p className="mt-3 text-[14.5px] leading-[1.8] text-muted-foreground">{description}</p>
            {capabilities.length > 0 ? (
              <div className="mt-4 flex flex-wrap gap-2">
                {capabilities.map((capability) => (
                  <span
                    key={capability}
                    className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-semibold text-foreground"
                  >
                    {capabilityLabel(capability)}
                  </span>
                ))}
              </div>
            ) : null}

            <h2 className="mb-3.5 mt-[30px] text-[17px] font-semibold text-foreground">如何使用</h2>
            <div className="flex flex-wrap gap-3">
              {usageSteps.map((step, index) => (
                <div key={`${step.step}-${step.title}`} className="min-w-[180px] flex-1 rounded-[12px] border border-border bg-card px-4 py-[15px]">
                  <span className="grid h-[26px] w-[26px] place-items-center rounded-[8px] bg-muted text-[13px] font-semibold text-foreground">
                    {step.step || index + 1}
                  </span>
                  <p className="mt-2.5 text-sm font-semibold text-foreground">{step.title}</p>
                  {step.description ? (
                    <p className="mt-1 text-[12.5px] leading-[1.55] text-muted-foreground">{step.description}</p>
                  ) : null}
                </div>
              ))}
            </div>

            {agents.length > 0 ? (
              <>
                <h2 className="mb-3.5 mt-[30px] text-[17px] font-semibold text-foreground">预置智能体</h2>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {agents.map((agent) => (
                    <div key={agent.key ?? agent.name} className="rounded-[12px] border border-border bg-card p-4">
                      <div className="flex items-center gap-2">
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] bg-muted text-foreground">
                          <MessageSquare size={16} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-foreground">{agent.name}</p>
                          {agent.default ? <p className="text-[11px] font-semibold text-[hsl(var(--swf-success))]">默认启用</p> : null}
                        </div>
                      </div>
                      {agent.role ? <p className="mt-3 text-[12.5px] leading-5 text-muted-foreground">{agent.role}</p> : null}
                      {agent.description ? <p className="mt-1 text-[12px] leading-5 text-muted-foreground">{agent.description}</p> : null}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>

          <div className="w-full shrink-0 lg:w-[320px]">
            <h2 className="mb-3.5 text-[17px] font-semibold text-foreground">模板包含</h2>
            <div className="rounded-[12px] border border-border bg-card p-1.5">
              {included.map((item) => (
                <div key={item} className="flex items-center gap-3 rounded-[8px] px-3 py-[11px] text-[13.5px] text-foreground hover:bg-muted">
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-muted text-foreground">
                    <CheckCircle2 size={14} />
                  </span>
                  {item}
                </div>
              ))}
            </div>

            {outputs.length > 0 ? (
              <>
                <h2 className="mb-3.5 mt-[26px] text-[17px] font-semibold text-foreground">交付成果</h2>
                <div className="space-y-3">
                  {outputs.map((output) => (
                    <div key={`${output.type ?? "output"}-${output.name}`} className="rounded-[12px] border border-border bg-card p-4">
                      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                        <FileText size={16} className="text-foreground" />
                        {output.name}
                      </div>
                      {output.description ? (
                        <p className="mt-2 text-[12.5px] leading-5 text-muted-foreground">{output.description}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </div>
    </section>
  )
}

function TemplateInfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-semibold text-foreground">{value}</span>
    </div>
  )
}
