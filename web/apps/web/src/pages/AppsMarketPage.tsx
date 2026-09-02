import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ExternalLink, LayoutGrid, Rocket, Search, Star } from "lucide-react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { apiFetch, publishedAppsApi, useRuntimeFeaturesStore, type PublishedApp } from "@/agent"
import {
  PUBLISHED_APP_STATUS_CLASS,
  PUBLISHED_APP_STATUS_LABELS,
  resolveAppUrl,
  resolveMarketServiceUrl,
} from "@/lib/published-apps"
import { cn } from "@/lib/utils"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 应用市场页：两个选项卡区分来源——「市场应用」是 blade-os 市场目录
 * （经 ba server 只读转发，未接入 blade-os 时整卡不展示），「自有应用」
 * 是当前账号发布的应用（本地台账，不依赖 blade-os）。只做浏览和打开，
 * 下线/统计留在「管理已发布应用」（/apps），安装到桌面留在 blade-os。
 */
export function AppsMarketPage() {
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      // 窄屏传实时 sidebarMode 的理由同 KnowledgeBasesPage。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
        <div className="mx-auto max-w-5xl px-8 py-9">
          <AppsMarketContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

interface MarketListing {
  id: string | number
  name: string
  summary?: string | null
  icon?: { type?: string; name?: string; background?: string } | null
  category?: string | null
  owner?: string | null
  featured?: boolean
  available?: boolean
  install_total?: number | null
  rating_avg?: number | null
  rating_count?: number | null
}

type SourceTab = "market" | "own"

export function AppsMarketContent() {
  const [, navigate] = useLocation()
  const osEnabled = useRuntimeFeaturesStore((state) => state.osEnabled)
  // osEnabled 由 /api/config 异步填充，直达本页时首帧可能还是 false——默认 tab
  // 用派生值，用户没点过就跟着 osEnabled 走，点过以用户选择为准。
  const [userTab, setUserTab] = useState<SourceTab | null>(null)
  const tab: SourceTab = userTab ?? (osEnabled ? "market" : "own")
  const [keyword, setKeyword] = useState("")

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <h1 className="text-[22px] font-semibold text-[hsl(var(--foreground))]">应用市场</h1>
          <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
            {osEnabled ? "同事发布的应用，点击即可打开使用" : "你发布的应用，点击即可打开使用"}
          </p>
        </div>
        <div className="order-last flex w-full items-center gap-2 rounded-[10px] border border-[hsl(var(--swf-border-strong))] bg-[hsl(var(--card))] px-3 py-2 sm:order-none sm:w-auto">
          <Search size={14} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索应用"
            className="w-full bg-transparent text-[13px] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] sm:w-36"
          />
        </div>
      </div>

      {osEnabled ? (
        <div className="flex items-center gap-1 rounded-[10px] bg-[hsl(var(--muted))] p-1 self-start w-fit">
          {(
            [
              { id: "market", label: "市场应用" },
              { id: "own", label: "自有应用" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setUserTab(item.id)}
              className={cn(
                "rounded-[8px] px-3.5 py-1.5 text-[13px] transition-colors",
                tab === item.id
                  ? "bg-[hsl(var(--card))] font-medium text-[hsl(var(--foreground))] shadow-[var(--swf-shadow-raised)]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "market" && osEnabled ? (
        <MarketListingsGrid keyword={keyword} />
      ) : (
        <OwnAppsGrid keyword={keyword} onManage={() => navigate("/apps")} />
      )}
    </div>
  )
}

/** tabler 图标 ba 侧不装依赖，统一降级成同色系色块 + 名称首字符。 */
const ICON_BACKGROUNDS: Record<string, string> = {
  blue: "bg-sky-600",
  green: "bg-emerald-600",
  purple: "bg-violet-600",
  orange: "bg-orange-600",
  red: "bg-rose-600",
  teal: "bg-teal-600",
  pink: "bg-pink-600",
  yellow: "bg-amber-500",
}

function MarketIcon({ listing }: { listing: MarketListing }) {
  const background =
    (listing.icon?.background && ICON_BACKGROUNDS[listing.icon.background]) || "bg-slate-600"
  return (
    <span
      className={cn(
        "grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[15px] font-semibold text-white",
        background,
      )}
      aria-hidden="true"
    >
      {(listing.name || "?").slice(0, 1)}
    </span>
  )
}

/** 300ms 防抖：搜索词透传服务端 q（上游在截断前过滤），避免只筛到前 200 条快照。 */
function useDebouncedValue(value: string, delayMs = 300): string {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

function MarketListingsGrid({ keyword }: { keyword: string }) {
  const q = useDebouncedValue(keyword.trim())
  const query = useQuery({
    queryKey: ["market-listings", q],
    queryFn: () =>
      apiFetch<{ items: MarketListing[] }>(
        `/api/market-publish/listings?limit=200${q ? `&q=${encodeURIComponent(q)}` : ""}`,
      ),
    staleTime: 60_000,
    // available（服务是否在跑）会变，而全局 QueryClient 关了 focus refetch、
    // staleTime 只标脏不重拉——不轮询的话恢复了的应用会一直显示"暂不可用"。
    // 间隔对齐 blade-os-services 的在线状态轮询节奏。
    refetchInterval: 60_000,
    placeholderData: (previous) => previous,
  })
  const [openingId, setOpeningId] = useState<MarketListing["id"] | null>(null)
  const listings = query.data?.items ?? []

  const openListing = async (listing: MarketListing) => {
    setOpeningId(listing.id)
    // 先同步开窗再异步取地址：window.open 放在 await 之后会超出浏览器的
    // 用户手势窗口，被当弹窗拦截且无任何提示。
    const popup = window.open("about:blank", "_blank")
    if (popup) popup.opener = null
    try {
      const access = await apiFetch<{
        service_url: string
        public_url: string
        service_status: string
      }>(`/api/market-publish/listings/${encodeURIComponent(String(listing.id))}/access`)
      const url = resolveMarketServiceUrl(access.service_url, access.public_url)
      if (access.service_status !== "running" || !url) {
        popup?.close()
        toast.error(access.service_status !== "running" ? "应用暂不可用，服务未在运行" : "应用没有可访问的地址")
        return
      }
      if (popup) {
        popup.location.replace(url)
      } else {
        window.open(url, "_blank", "noopener,noreferrer")
      }
    } catch {
      popup?.close()
      toast.error("获取应用地址失败，请稍后重试")
    } finally {
      setOpeningId(null)
    }
  }

  if (query.isPending) return <CardSkeletons />
  if (query.isError) {
    return (
      <RetryBlock text="市场应用暂时无法读取" onRetry={() => void query.refetch()} />
    )
  }
  if (listings.length === 0) {
    return (
      <EmptyBlock
        icon={<LayoutGrid size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" />}
        title={keyword.trim() ? "没有匹配的应用" : "市场里还没有应用"}
        hint={keyword.trim() ? "换个关键词试试" : "同事从软件工厂发布应用后，这里就能看到"}
      />
    )
  }
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {listings.map((listing) => {
        // 上游已带 available（背后服务是否 running），停掉的应用直接渲染成
        // 不可点，别先开一个空白窗再告诉用户不可用。
        const openable = listing.available !== false
        return (
        <button
          key={listing.id}
          type="button"
          onClick={() => void openListing(listing)}
          disabled={!openable || openingId !== null}
          title={openable ? `打开「${listing.name}」` : `「${listing.name}」暂不可用`}
          className={cn(
            "group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors",
            openable
              ? "hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)] disabled:opacity-60"
              : "cursor-default opacity-80",
          )}
        >
          <div className="flex w-full items-center gap-2.5">
            <MarketIcon listing={listing} />
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
              {listing.name}
            </span>
            {listing.featured ? (
              <span className="shrink-0 rounded-full bg-[hsl(var(--swf-warning-soft))] px-2 py-0.5 text-[11px] text-[hsl(var(--swf-warning))]">
                精选
              </span>
            ) : null}
          </div>
          <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">
            {listing.summary?.trim() || "暂无介绍"}
          </p>
          <div className="flex w-full items-center gap-2 text-[12px] text-[hsl(var(--swf-disabled-foreground))]">
            <span className="truncate">
              {listing.owner || "匿名"}
              {typeof listing.rating_avg === "number" && (listing.rating_count ?? 0) > 0 ? (
                <span className="ml-2 inline-flex items-center gap-0.5">
                  <Star size={11} aria-hidden="true" />
                  {listing.rating_avg.toFixed(1)}
                </span>
              ) : null}
              {(listing.install_total ?? 0) > 0 ? (
                <span className="ml-2">{listing.install_total} 人用过</span>
              ) : null}
            </span>
            <span
              className={cn(
                "ml-auto flex shrink-0 items-center gap-1",
                openable
                  ? "text-[hsl(var(--muted-foreground))] transition-colors group-hover:text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--swf-disabled-foreground))]",
              )}
            >
              <ExternalLink size={12} aria-hidden="true" />
              {!openable ? "暂不可用" : openingId === listing.id ? "打开中…" : "打开"}
            </span>
          </div>
        </button>
        )
      })}
    </div>
  )
}

function OwnAppsGrid({ keyword, onManage }: { keyword: string; onManage: () => void }) {
  const query = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
  })

  const apps = useMemo(() => {
    const items = query.data ?? []
    const trimmed = keyword.trim().toLowerCase()
    if (!trimmed) return items
    return items.filter((app) => app.name.toLowerCase().includes(trimmed))
  }, [query.data, keyword])

  if (query.isPending) return <CardSkeletons />
  if (query.isError) {
    return <RetryBlock text="自有应用暂时无法读取" onRetry={() => void query.refetch()} />
  }
  if (apps.length === 0) {
    return (
      <EmptyBlock
        icon={<Rocket size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" />}
        title={keyword.trim() ? "没有匹配的应用" : "还没有发布过应用"}
        hint={keyword.trim() ? "换个关键词试试" : "在软件工厂里开发并发布应用后，这里就能看到"}
      />
    )
  }
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {apps.map((app) => (
          <OwnAppCard key={app.session_id} app={app} />
        ))}
      </div>
      <button
        type="button"
        onClick={onManage}
        className="text-[13px] text-[hsl(var(--muted-foreground))] underline-offset-2 hover:underline"
      >
        管理已发布应用（下线 / 访问统计）→
      </button>
    </div>
  )
}

function OwnAppCard({ app }: { app: PublishedApp }) {
  const url = resolveAppUrl(app.url)
  // 判定与 PublishedAppsPage 的 disabledLink 一致：非运行中不给打开；
  // blade-os 部署被删后 url 可能为空，点了会开出一份当前页面。
  const openable = app.status === "running" && Boolean(url)
  const cardClass =
    "group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors"
  const body = (
    <>
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[hsl(var(--muted))] text-[16px]">
          {app.icon || "🚀"}
        </span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
          {app.name}
        </span>
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[11px] ring-1",
            PUBLISHED_APP_STATUS_CLASS[app.status],
          )}
        >
          {PUBLISHED_APP_STATUS_LABELS[app.status]}
        </span>
      </div>
      <p className="line-clamp-1 w-full break-all text-[12px] text-[hsl(var(--muted-foreground))]">
        {url || "暂无访问地址"}
      </p>
      <span
        className={cn(
          "flex w-full items-center justify-end gap-1 text-[12px]",
          openable
            ? "text-[hsl(var(--muted-foreground))] transition-colors group-hover:text-[hsl(var(--foreground))]"
            : "text-[hsl(var(--swf-disabled-foreground))]",
        )}
      >
        <ExternalLink size={12} aria-hidden="true" />
        {openable ? "打开" : "暂不可用"}
      </span>
    </>
  )

  if (!openable) {
    return <div className={cn(cardClass, "cursor-default opacity-80")}>{body}</div>
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={`打开「${app.name}」`}
      className={cn(
        cardClass,
        "hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)]",
      )}
    >
      {body}
    </a>
  )
}

function CardSkeletons() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }).map((_, index) => (
        <div
          key={`app-skeleton-${index}`}
          className="h-[124px] animate-pulse rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
          aria-hidden="true"
        />
      ))}
    </div>
  )
}

function RetryBlock({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
      <p>{text}</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
      >
        重试
      </button>
    </div>
  )
}

function EmptyBlock({
  icon,
  title,
  hint,
}: {
  icon: React.ReactNode
  title: string
  hint: string
}) {
  return (
    <div className="rounded-xl border border-dashed border-[hsl(var(--swf-border-strong))] px-6 py-14 text-center">
      {icon}
      <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
      <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">{hint}</p>
    </div>
  )
}
