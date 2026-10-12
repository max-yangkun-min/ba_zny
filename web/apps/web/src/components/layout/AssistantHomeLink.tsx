import { Home } from "lucide-react"
import { Link } from "wouter"

/** 应用内导航保留当前部署的域名、端口及 Router base。 */
export function AssistantHomeLink() {
  return (
    <Link
      href="/chat"
      title="返回 Blade Agent 主页"
      aria-label="返回 Blade Agent 主页"
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Home size={14} aria-hidden="true" />
      <span className="hidden sm:inline">返回主页</span>
    </Link>
  )
}
