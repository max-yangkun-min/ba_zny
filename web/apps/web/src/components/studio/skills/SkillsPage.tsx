import { apiFetch, sessionsApi } from "@agent/core"
import { useLocation } from "wouter"
import { useState } from "react"
import { X } from "lucide-react"
import { useSkillCreatorStore } from "@/stores/skill-creator-store"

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
  const [, setLocation] = useLocation()
  const setSkillInfo = useSkillCreatorStore((state) => state.setSkillInfo)
  const [showDialog, setShowDialog] = useState(false)
  const [skillName, setSkillName] = useState("")
  const [skillDescription, setSkillDescription] = useState("")
  const [isCreating, setIsCreating] = useState(false)

  const handleOpenDialog = () => {
    setSkillName("")
    setSkillDescription("")
    setShowDialog(true)
  }

  const handleConfirm = async () => {
    if (!skillName.trim()) {
      alert("请输入技能名称")
      return
    }

    setIsCreating(true)
    try {
      // Create a new session
      const response = await sessionsApi.createSession(`SKILL Creator: ${skillName}`)
      const sessionId = response.session_id

      // Initialize skill_data directory structure with name and description
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/init-skill-creator`, {
        method: "POST",
        body: JSON.stringify({
          name: skillName,
          description: skillDescription,
        }),
      })

      // Store skill info for initial message
      setSkillInfo(sessionId, {
        name: skillName,
        description: skillDescription,
      })

      // Navigate to SkillCreatorPage
      setLocation(`/skill_creator?session_id=${encodeURIComponent(sessionId)}`)
    } catch (error) {
      console.error("Failed to create skill:", error)
      alert("Failed to create skill")
    } finally {
      setIsCreating(false)
      setShowDialog(false)
    }
  }

  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">技能管理</h2>
          <button
            type="button"
            onClick={handleOpenDialog}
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

      {/* Create Skill Dialog */}
      {showDialog && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/50 z-50">
          <div className="rounded-lg bg-[hsl(var(--card))] p-6 w-full max-w-md shadow-lg">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-white">新建技能</h3>
              <button
                type="button"
                onClick={() => setShowDialog(false)}
                disabled={isCreating}
                className="text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="skill-name"
                  className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1"
                >
                  技能名称
                </label>
                <input
                  id="skill-name"
                  type="text"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  disabled={isCreating}
                  placeholder="输入技能名称..."
                  className="w-full px-3 py-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--studio-primary))] disabled:opacity-50"
                />
              </div>

              <div>
                <label
                  htmlFor="skill-description"
                  className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1"
                >
                  技能描述
                </label>
                <textarea
                  id="skill-description"
                  value={skillDescription}
                  onChange={(e) => setSkillDescription(e.target.value)}
                  disabled={isCreating}
                  placeholder="输入技能描述..."
                  rows={3}
                  className="w-full px-3 py-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--studio-primary))] disabled:opacity-50 resize-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-3 mt-6">
              <button
                type="button"
                onClick={() => setShowDialog(false)}
                disabled={isCreating}
                className="px-4 py-2 rounded-md border border-[hsl(var(--border))] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] transition-colors disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={isCreating || !skillName.trim()}
                className="px-4 py-2 rounded-md bg-[hsl(var(--studio-primary))] text-[hsl(var(--studio-primary-fg))] font-medium hover:bg-[hsl(265_70%_50%)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isCreating ? "创建中..." : "确认"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
