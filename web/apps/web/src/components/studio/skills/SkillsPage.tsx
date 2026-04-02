type MockSkill = {
  id: string
  name: string
  org: string
  version: string
  description: string
  tags: string[]
  resources: string[]
}

type GroupedSkills = {
  org: string
  skills: MockSkill[]
}

const MOCK_SKILLS_GROUPS: GroupedSkills[] = [
  {
    org: "daily",
    skills: [
      {
        id: "skill-daily-invoice-reimbursement",
        org: "daily",
        name: "领钞发票报销",
        version: "v1.0.1",
        description:
          "基于财务规则自动生成报销凭证与付款单，支持预算校验与税率推算。",
        tags: ["财务", "自动化", "流程化"],
        resources: ["PostgreSQL用户行为分析库", "HTTP Dify 营销助手", "MCP智能体"],
      },
      {
        id: "skill-daily-kpi-dashboard",
        org: "daily",
        name: "KPI看板生成",
        version: "v0.9.4",
        description: "按天/周/月生成运营 KPI 看板，支持趋势对比和异常指标提示。",
        tags: ["运营", "看板", "数据分析"],
        resources: ["MySQL订单中心", "PostgreSQL用户行为分析库"],
      },
    ],
  },
  {
    org: "ops",
    skills: [
      {
        id: "skill-ops-environment",
        org: "ops",
        name: "IT环境开通",
        version: "v1.2.0",
        description: "自动化处理环境申请、权限分配与资源配额审批。",
        tags: ["运维", "审批", "权限"],
        resources: ["MCP智能体", "HTTP智能体", "OPENAI_API_KEY"],
      },
    ],
  },
]

export function SkillsPage() {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">技能管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建技能
          </button>
        </header>

        <div className="space-y-6">
          {MOCK_SKILLS_GROUPS.map((group) => (
            <section key={group.org} className="space-y-3">
              <h3 className="text-sm font-semibold text-white">{group.org}</h3>
              <div className="grid gap-4 md:grid-cols-3">
                {group.skills.map((skill) => (
                  <article
                    key={skill.id}
                    className="flex min-h-[200px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
                  >
                    <div className="mb-2">
                      <h4 className="text-sm font-semibold text-white">{skill.name}</h4>
                      <p className="text-xs text-white/60">版本号：{skill.version}</p>
                    </div>

                    <p className="mb-3 text-xs text-white/65">{skill.description}</p>

                    <div className="mb-3 text-xs text-white/75">
                      tags：{skill.tags.join(" / ")}
                    </div>

                    <p className="mt-auto text-xs text-white/80">
                      引用资源：{skill.resources.length}
                    </p>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
