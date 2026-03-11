/**
 * Standalone development page for Plan UI components.
 * Access at /plan-dev
 */
import { PlanVisualization, downloadPlanLog } from "@agent/core/plan"
import { useState } from "react"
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
]

export function PlanDevPage() {
  const [autoPlay, setAutoPlay] = useState(true)

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-3">
        <h1 className="text-sm font-semibold">Plan UI Dev</h1>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setAutoPlay((v) => !v)}
            className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            {autoPlay ? "切换: 历史模式" : "切换: 动画模式"}
          </button>
          <button
            type="button"
            onClick={downloadPlanLog}
            className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            导出事件日志
          </button>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            {autoPlay ? "动画播放" : "历史回看"} · {planMockMessages.length} messages
          </span>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-4xl">
          <PlanVisualization
            key={String(autoPlay)}
            messages={planMockMessages}
            autoPlay={autoPlay}
            allSkillNames={MOCK_ALL_SKILLS}
          />
        </div>
      </div>
    </div>
  )
}
