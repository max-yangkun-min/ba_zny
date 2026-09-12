import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { refreshSiteVisits, useSiteVisitsSummary } from "@/lib/site-visits"
import { useEffect } from "react"

/** 展示期间只读刷新间隔。轮询是只读的，不增加 PV。 */
const REFRESH_INTERVAL_MS = 60_000

const numberFormat = new Intl.NumberFormat("en-US")

/**
 * Chat 顶部的全站访问统计。
 *
 * 显示"当前在线人数 / 今日访问量 / 总访问量"：第一项实际是北京时间当天的
 * UV（去重访客数），不是实时在线人数，所以不用在线绿点。数字等宽，避免刷新
 * 时跳动。首次读取成功前不渲染；失败继续保持隐藏，不显示假零，也不弹提示。
 * 组件只在 Chat 布局挂载，离开即停止轮询，重新进入立即读一次。
 *
 * 是否展示由管理员在运营中心控制，默认关闭（见 `site_visits_config`）。
 * 关闭时连只读轮询也不发：不展示就不要有请求。访问记录不受此开关影响，
 * 始终由上报入口照常计数。
 */
export function SiteVisitsBadge({ className = "" }: { className?: string }) {
  const visible = useRuntimeFeaturesStore((state) => state.siteVisitsVisible)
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
      className={`flex items-center gap-1.5 whitespace-nowrap text-[11px] tabular-nums text-[hsl(var(--muted-foreground))] sm:text-[12px] ${className}`}
      title="当前在线人数：北京时间今天出现过的访客数（按天去重）；今日访问量：今天打开页面的次数；总访问量：功能上线以来的累计次数。"
    >
      {metrics.map(([label, value], index) => (
        <span key={label} className="flex items-center gap-1.5">
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          <span>
            {label}{" "}
            <span className="font-medium text-[hsl(var(--foreground))]">
              {numberFormat.format(value)}
            </span>
          </span>
        </span>
      ))}
    </div>
  )
}
