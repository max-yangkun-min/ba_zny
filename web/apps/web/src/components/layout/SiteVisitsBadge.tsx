import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { refreshSiteVisits, useSiteVisitsSummary } from "@/lib/site-visits"
import { useEffect } from "react"

const REFRESH_INTERVAL_MS = 60_000

const numberFormat = new Intl.NumberFormat("en-US")

export function SiteVisitsBadge({ className = "", inSettings = false }: { className?: string; inSettings?: boolean }) {
  const enabled = useRuntimeFeaturesStore((state) => state.siteVisitsVisible)
  const inProfile = usePackProfileStore((state) => state.profile?.regions["sidebar.badges"]?.some((c) => c.id === "sidebar.visits") ?? false)
  const visible = enabled && (inSettings || inProfile)
  const summary = useSiteVisitsSummary()

  useEffect(() => {
    if (!visible) {
      return
    }
    void refreshSiteVisits()
    const timer = window.setInterval(() => {
      void refreshSiteVisits()
    }, REFRESH_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [visible])

  if (!visible || !summary) {
    return null
  }

  const metrics = [
    ["当前在线", summary.today_uv],
    ["今日访问", summary.today_pv],
    ["总访问", summary.total_pv],
  ] as const

  return (
    <div
      className={`flex items-center gap-1.5 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground sm:text-[12px] ${className}`}
      title="当前在线人数：北京时间今天出现过的访客数（按天去重）；今日访问量：今天打开页面的次数；总访问量：功能上线以来的累计次数。"
    >
      {metrics.map(([label, value], index) => (
        <span key={label} className="flex items-center gap-1.5">
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          <span>
            {label}{" "}
            <span className="font-medium text-foreground">
              {numberFormat.format(value)}
            </span>
          </span>
        </span>
      ))}
    </div>
  )
}
