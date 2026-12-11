import { useAgentAppearance } from "@/agent/api/public-config"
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
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { CategoryRail } from "@/catalog/CategoryRail"
import { catalogCardGridClass } from "@/catalog/catalog-layout"
import { PinButton } from "@/catalog/PinButton"
import { usePins } from "@/catalog/pins"
import { AGENT_GROUPS, matchOfficeItems, matchesFocus, textTags, type CatalogFocus } from "@/catalog/taxonomy"
import { useCatalogFocus } from "@/catalog/use-catalog-focus"

export function AppsMarketPage() {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-background">
      <div className="w-full px-8 py-9">
        <AppsMarketContent />
      </div>
    </main>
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
  const [userTab, setUserTab] = useState<SourceTab | null>(null)
  const tab: SourceTab = userTab ?? (osEnabled ? "market" : "own")
  const [keyword, setKeyword] = useState("")
  const q = useDebouncedValue(keyword.trim())
  const marketCatalog = useQuery({
    queryKey: ["market-listings", q],
    queryFn: () => apiFetch<{ items: MarketListing[] }>(`/api/market-publish/listings?limit=200${q ? `&q=${encodeURIComponent(q)}` : ""}`),
    enabled: tab === "market" && osEnabled,
    staleTime: 60_000,
  })
  const ownCatalog = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
    enabled: !(tab === "market" && osEnabled),
  })
  const officeRows = useMemo(() => {
    if (tab === "market" && osEnabled) {
      return (marketCatalog.data?.items ?? []).map((listing) => ({
        id: `listing:${listing.id}`,
        catIds: matchOfficeItems(listing.name, listing.summary || "", [...textTags((listing as { tags?: unknown }).tags), listing.category || ""].filter(Boolean)),
      }))
    }
    const term = keyword.trim().toLowerCase()
    return (ownCatalog.data ?? [])
      .filter((app) => !term || app.name.toLowerCase().includes(term))
      .map((app) => ({ id: `app:${app.session_id}`, catIds: matchOfficeItems(app.name, "", []) }))
  }, [tab, osEnabled, marketCatalog.data, ownCatalog.data, keyword])
  const catalog = useCatalogFocus(AGENT_GROUPS, officeRows.map((row) => row.catIds))

  return (
    <div className="flex w-full items-start gap-6">
      <CategoryRail
        label="应用分类"
        groups={AGENT_GROUPS}
        counts={catalog.counts}
        focus={catalog.focus}
        openId={catalog.openId}
        onFocus={catalog.setFocus}
        onOpen={catalog.setOpenId}
      />
      <div className="min-w-0 flex-1 space-y-6">
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <h1 className="text-[22px] font-semibold text-foreground">应用市场</h1>
          <p className="text-[13px] text-muted-foreground">
            {osEnabled ? "同事发布的应用，点击即可打开使用" : "你发布的应用，点击即可打开使用"}
          </p>
        </div>
        <div className="order-last flex w-full items-center gap-2 rounded-[10px] border border-[hsl(var(--swf-border-strong))] bg-card px-3 py-2 sm:order-none sm:w-auto">
          <Search size={14} className="text-muted-foreground" aria-hidden="true" />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索应用"
            className="w-full bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground sm:w-36"
          />
        </div>
      </div>

      {osEnabled ? (
        <Tabs value={tab} onValueChange={(value) => setUserTab(value as SourceTab)}>
          <TabsList className="flex items-center gap-1 rounded-[10px] bg-muted p-1 self-start w-fit">
            {(
              [
                { id: "market", label: "市场应用" },
                { id: "own", label: "自有应用" },
              ] as const
            ).map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                className={cn(
                  "rounded-[8px] px-3.5 py-1.5 text-[13px] transition-colors",
                  tab === item.id
                    ? "bg-card font-medium text-foreground shadow-[var(--swf-shadow-raised)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}

      {tab === "market" && osEnabled ? (
        <MarketListingsGrid keyword={keyword} focus={catalog.focus} />
      ) : (
        <OwnAppsGrid keyword={keyword} focus={catalog.focus} onManage={() => navigate("/apps")} />
      )}
      </div>
    </div>
  )
}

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

function useDebouncedValue(value: string, delayMs = 300): string {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

function MarketListingsGrid({ keyword, focus }: { keyword: string; focus: CatalogFocus | null }) {
  const { softwareFactoryTitle } = useAgentAppearance()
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
  const pins = usePins("agent")
  const visible = pins.order(
    listings.filter((listing) => matchesFocus(
      matchOfficeItems(listing.name, listing.summary || "", [...textTags((listing as { tags?: unknown }).tags), listing.category || ""].filter(Boolean)),
      AGENT_GROUPS,
      focus,
    )),
    (listing) => `listing:${listing.id}`,
  )

  const openListing = async (listing: MarketListing) => {
    setOpeningId(listing.id)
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
        icon={<LayoutGrid size={22} className="mx-auto text-muted-foreground" />}
        title={keyword.trim() ? "没有匹配的应用" : "市场里还没有应用"}
        hint={keyword.trim() ? "换个关键词试试" : `同事从${softwareFactoryTitle}发布应用后，这里就能看到`}
      />
    )
  }
  if (!visible.length) return <p className="text-sm text-muted-foreground">这一分类下没有应用</p>
  return (
    <div className={catalogCardGridClass}>
      {visible.map((listing) => {
        const openable = listing.available !== false
        const pinId = `listing:${listing.id}`
        return (
        <article
          key={listing.id}
          className={cn(
            "group flex flex-col gap-3 rounded-xl border border-border bg-card p-[18px] text-left",
            openable ? "" : "opacity-80",
          )}
        >
          <div className="flex w-full items-center gap-2.5">
            <MarketIcon listing={listing} />
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground">
              {listing.name}
            </span>
            <PinButton pinned={pins.isPinned(pinId)} onToggle={() => pins.toggle(pinId)} />
            {listing.featured ? (
              <span className="shrink-0 rounded-full bg-[hsl(var(--swf-warning-soft))] px-2 py-0.5 text-[11px] text-[hsl(var(--swf-warning))]">
                精选
              </span>
            ) : null}
          </div>
          <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-muted-foreground">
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
            <button
              type="button"
              disabled={!openable || openingId !== null}
              onClick={() => void openListing(listing)}
              title={openable ? `打开「${listing.name}」` : `「${listing.name}」暂不可用`}
              className={cn(
                "ml-auto flex shrink-0 items-center gap-1",
                openable
                  ? "text-muted-foreground hover:text-foreground disabled:opacity-60"
                  : "cursor-default text-[hsl(var(--swf-disabled-foreground))]",
              )}
            >
              <ExternalLink size={12} aria-hidden="true" />
              {!openable ? "暂不可用" : openingId === listing.id ? "打开中…" : "打开"}
            </button>
          </div>
        </article>
        )
      })}
    </div>
  )
}

function OwnAppsGrid({ keyword, focus, onManage }: { keyword: string; focus: CatalogFocus | null; onManage: () => void }) {
  const { softwareFactoryTitle } = useAgentAppearance()
  const query = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
  })

  const pins = usePins("agent")
  const apps = useMemo(() => {
    const items = query.data ?? []
    const trimmed = keyword.trim().toLowerCase()
    const matched = trimmed ? items.filter((app) => app.name.toLowerCase().includes(trimmed)) : items
    return pins.order(
      matched.filter((app) => matchesFocus(matchOfficeItems(app.name, "", []), AGENT_GROUPS, focus)),
      (app) => `app:${app.session_id}`,
    )
  }, [query.data, keyword, focus, pins])

  if (query.isPending) return <CardSkeletons />
  if (query.isError) {
    return <RetryBlock text="自有应用暂时无法读取" onRetry={() => void query.refetch()} />
  }
  if (apps.length === 0 && (query.data?.length ?? 0) > 0 && !keyword.trim()) {
    return <p className="text-sm text-muted-foreground">这一分类下没有应用</p>
  }
  if (apps.length === 0) {
    return (
      <EmptyBlock
        icon={<Rocket size={22} className="mx-auto text-muted-foreground" />}
        title={keyword.trim() ? "没有匹配的应用" : "还没有发布过应用"}
        hint={keyword.trim() ? "换个关键词试试" : `在${softwareFactoryTitle}里开发并发布应用后，这里就能看到`}
      />
    )
  }
  return (
    <div className="space-y-4">
      <div className={catalogCardGridClass}>
        {apps.map((app) => {
          const pinId = `app:${app.session_id}`
          return <OwnAppCard key={app.session_id} app={app} pinned={pins.isPinned(pinId)} onTogglePin={() => pins.toggle(pinId)} />
        })}
      </div>
      <button
        type="button"
        onClick={onManage}
        className="text-[13px] text-muted-foreground underline-offset-2 hover:underline"
      >
        管理已发布应用（下线 / 访问统计）→
      </button>
    </div>
  )
}

function OwnAppCard({ app, pinned, onTogglePin }: { app: PublishedApp; pinned: boolean; onTogglePin: () => void }) {
  const url = resolveAppUrl(app.url)
  const openable = app.status === "running" && Boolean(url)
  const cardClass =
    "group flex flex-col gap-3 rounded-xl border border-border bg-card p-[18px] text-left transition-colors"
  const body = (
    <>
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-[16px]">
          {app.icon || "🚀"}
        </span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground">
          {app.name}
        </span>
        <PinButton pinned={pinned} onToggle={onTogglePin} />
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[11px] ring-1",
            PUBLISHED_APP_STATUS_CLASS[app.status],
          )}
        >
          {PUBLISHED_APP_STATUS_LABELS[app.status]}
        </span>
      </div>
      <p className="line-clamp-1 w-full break-all text-[12px] text-muted-foreground">
        {url || "暂无访问地址"}
      </p>
      <span
        className={cn(
          "flex w-full items-center justify-end gap-1 text-[12px]",
          openable
            ? "text-muted-foreground transition-colors group-hover:text-foreground"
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
        "hover:border-[hsl(var(--swf-border-strong))] hover:bg-accent/40",
      )}
    >
      {body}
    </a>
  )
}

function CardSkeletons() {
  return (
    <div className={catalogCardGridClass}>
      {Array.from({ length: 6 }).map((_, index) => (
        <div
          key={`app-skeleton-${index}`}
          className="h-[124px] animate-pulse rounded-xl border border-border bg-card"
          aria-hidden="true"
        />
      ))}
    </div>
  )
}

function RetryBlock({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="space-y-2 text-sm text-muted-foreground">
      <p>{text}</p>
      <Button
        type="button"
        onClick={onRetry}
        className="rounded-md border border-border px-3 py-1 text-foreground"
      >
        重试
      </Button>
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
      <p className="mt-3 text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 text-[13px] text-muted-foreground">{hint}</p>
    </div>
  )
}
