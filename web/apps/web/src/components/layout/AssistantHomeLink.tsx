import { useAgentAppearance } from "@/agent/api/public-config"
import { Home } from "lucide-react"
import { Link } from "wouter"

export function AssistantHomeLink() {
  const { productName } = useAgentAppearance()
  const label = `返回 ${productName} 主页`
  return (
    <Link
      href="/chat"
      title={label}
      aria-label={label}
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Home size={14} aria-hidden="true" />
      <span className="hidden sm:inline">返回主页</span>
    </Link>
  )
}
