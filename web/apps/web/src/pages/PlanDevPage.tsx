/**
 * Standalone development page for Plan UI components.
 * Access at /plan-dev
 */
import { PlanVisualization, downloadPlanLog } from "@blade-hq/agent-kit/plan"
import { planMockMessages } from "../fixtures/plan-mock"

// TODO: 正式集成时从 useSkills() 获取，这里用 mock 数据演示词云效果
const MOCK_ALL_SKILLS = [
  "IT环境开通",
  "账号开通",
  "开发环境配置",
  "权限审批",
  "VPN配置",
  "邮箱开通",
  "代码审查",
  "安全合规检查",
  "数据库迁移",
  "API文档生成",
  "监控告警配置",
  "日志分析",
  "性能优化",
  "容器编排",
  "CI/CD流水线",
  "负载均衡配置",
  "密钥轮换",
  "备份恢复",
  "域名管理",
  "SSL证书管理",
  "用户权限审计",
  "项目初始化",
  "技术方案评审",
].map((name) => ({ skillId: name, displayName: name }))

export function PlanDevPage() {
  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-3">
        <h1 className="text-sm font-semibold">Plan UI Dev</h1>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={downloadPlanLog}
            className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            导出事件日志
          </button>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            即时渲染 · {planMockMessages.length} messages
          </span>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-4xl">
          <PlanVisualization messages={planMockMessages} allSkillNames={MOCK_ALL_SKILLS} />
        </div>
      </div>
    </div>
  )
}
