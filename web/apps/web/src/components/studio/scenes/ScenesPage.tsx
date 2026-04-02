import type { Scene } from "@agent/core"

const SCENES: Scene[] = [
  {
    id: "scene-office",
    name: "日常办公场景",
    description: "跨部门协同工作流下的统一入口，包含报销、工单与日常审批。",
    status: "published",
    skills: ["领钞发票报销", "KPI看板生成", "IT环境开通"],
  },
  {
    id: "scene-combat",
    name: "联合作战场景",
    description: "用于突发事件联合响应，整合情报、调度和处置建议。",
    status: "published",
    skills: ["KPI看板生成", "领钞发票报销"],
  },
  {
    id: "scene-service",
    name: "客户服务场景",
    description: "客户咨询、知识问答与工单流转的统一编排页面。",
    status: "draft",
    skills: ["Dify RAG 知识检索", "HTTP Dify 营销助手"],
  },
]

function statusBadge(status: Scene["status"]) {
  if (status === "published") {
    return {
      label: "已发布",
      dot: "bg-[hsl(var(--studio-primary))]",
      wrapper:
        "border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] text-[hsl(var(--studio-primary))]",
    }
  }

  return {
    label: "草稿",
    dot: "bg-white/50",
    wrapper: "border-white/25 bg-white/10 text-white/75",
  }
}

export function ScenesPage() {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">场景管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建场景
          </button>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          {SCENES.map((scene) => {
            const tag = statusBadge(scene.status)

            return (
              <article
                key={scene.id}
                className="flex min-h-[220px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">{scene.name}</h3>
                  <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${tag.wrapper}`}>
                    <span className={`size-2 rounded-full ${tag.dot}`} />
                    {tag.label}
                  </span>
                </div>

                <p className="mb-3 text-xs text-white/65">
                  {scene.description}
                </p>

                <div className="flex-1">
                  <div className="mb-2 text-xs text-white/60">包含技能</div>
                  <ul className="space-y-2">
                    {scene.skills.map((skill) => (
                      <li
                        key={skill}
                        className="rounded-md border border-white/10 bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs text-white"
                      >
                        {skill}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    className="rounded-md border border-white/20 px-3 py-1.5 text-xs transition-colors hover:border-white/40 hover:bg-white/5"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="rounded-md border border-[hsl(var(--studio-primary))]/40 px-3 py-1.5 text-xs text-[hsl(var(--studio-primary))] transition-colors hover:bg-[hsl(var(--studio-accent))]"
                  >
                    复制链接
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
