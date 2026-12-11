import { useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BookOpen,
  CirclePlus,
  Clock,
  Download,
  Globe,
  Loader2,
  Lock,
  MessageSquarePlus,
  Store,
  Users,
} from "lucide-react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { knowledgeApi } from "@/agent/api/registry"
import type { KnowledgeBase } from "@/agent/schemas/knowledge-base"
import { useKnowledgeBases } from "@/agent/hooks/use-registry"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/components/toggle-group"
import { cn } from "@/lib/utils"
import { queryKeys } from "@/lib/query-keys"
import { KbSettingsDialog } from "../components/knowledge/KbSettingsDialog"
import { CategoryRail } from "@/catalog/CategoryRail"
import { catalogCardGridClass } from "@/catalog/catalog-layout"
import { PinButton } from "@/catalog/PinButton"
import { usePins } from "@/catalog/pins"
import { KNOWLEDGE_GROUPS, matchKnowledgeItems, matchesFocus, textTags } from "@/catalog/taxonomy"
import { useCatalogFocus } from "@/catalog/use-catalog-focus"

/**
 * 知识库页：对齐 bh 知识库的市场化形态——「我的库」（自己的+已安装，
 * 与 @ 联想同口径）和「市场」（同事上架的库，点击即装）双 tab。
 * 建库/上传/审核留在能力中心，这里只做"看见、装上、拿去问"。
 */
export function KnowledgeBasesPage() {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-background">
      <div className="w-full px-8 py-9">
        <KnowledgeBasesContent />
      </div>
    </main>
  )
}

const VISIBILITY_LABELS: Record<string, { label: string; Icon: typeof Lock }> = {
  private: { label: "私有", Icon: Lock },
  shared: { label: "共享", Icon: Users },
  pending: { label: "审核中", Icon: Clock },
  public: { label: "已上架", Icon: Globe },
}

function indexSummary(kb: KnowledgeBase): string {
  const total = kb.doc_count
  if (typeof total !== "number") return ""
  if (typeof kb.ready_count === "number") return `${kb.ready_count}/${total} 份文档已索引`
  return `${total} 份文档`
}

type KbTab = "mine" | "market"

/**
 * 和 knowledge-library 的 `_require_document_creator` 同一条：
 * 无主库可以看文档，有主必须是创建者。不看平台管理员。
 *
 * 列表上的 `owner_user_id` 是 Hub 内部用户 id。BA `/api/auth/me` 的 `id` 是
 * Casdoor sub，对不上，不能拿来比。服务端用 Hub `/api/auth/me` 的 `id` 比完，
 * 把结果写在 `can_open_documents`。这里只读这个结果，避免非创建者先打进文档接口再吃 403。
 */
function canOpenKnowledgeDocuments(kb: KnowledgeBase): boolean {
  if (kb.owner_user_id == null) return true
  return kb.can_open_documents === true
}

function chatHref(kb: KnowledgeBase): string {
  return `/chat?library=${kb.id}&library_name=${encodeURIComponent(kb.name)}`
}

export function KnowledgeBasesContent() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<KbTab>("mine")
  const [creating, setCreating] = useState(false)
  const mine = useKnowledgeBases()
  const marketQuery = useQuery({
    queryKey: queryKeys.knowledge.market,
    queryFn: ({ signal }) => knowledgeApi.listMarket({ signal }),
    staleTime: 60_000,
    enabled: tab === "market",
  })
  const installMutation = useMutation({
    mutationFn: (id: number) => knowledgeApi.install(id),
  })
  const installKb = (kb: KnowledgeBase) => {
    installMutation.mutate(kb.id, {
      onSuccess: () => {
        // 我的库列表和 @ 联想共用同一个 queryKey，一起刷新。
        void queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.list })
        void queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.market })
        navigate(chatHref(kb))
      },
      onError: (error) => toast.error(`「${kb.name}」安装失败`, { description: error.message || "请稍后重试" }),
    })
  }

  const loading = tab === "mine" ? mine.loading : marketQuery.isPending
  const errored = tab === "mine" ? Boolean(mine.error) : marketQuery.isError
  const retry = () => (tab === "mine" ? void mine.refetch() : void marketQuery.refetch())
  const items = useMemo(
    () => (tab === "mine" ? mine.data : (marketQuery.data ?? [])),
    [tab, mine.data, marketQuery.data],
  )
  const idLists = useMemo(
    () => items.map((kb) => matchKnowledgeItems(kb.name, kb.description || "", textTags((kb as { tags?: unknown }).tags))),
    [items],
  )
  const catalog = useCatalogFocus(KNOWLEDGE_GROUPS, idLists)
  const pins = usePins("kb")
  const visible = pins.order(
    items.filter((kb, index) => matchesFocus(idLists[index] ?? [], KNOWLEDGE_GROUPS, catalog.focus)),
    (kb) => String(kb.id),
  )

  return (
    <div className="flex w-full items-start gap-6">
      <CategoryRail
        label="知识库分类"
        groups={KNOWLEDGE_GROUPS}
        counts={catalog.counts}
        focus={catalog.focus}
        openId={catalog.openId}
        onFocus={catalog.setFocus}
        onOpen={catalog.setOpenId}
      />
      <div className="min-w-0 flex-1 space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-[22px] font-semibold text-foreground">知识库</h1>
        <p className="text-[13px] text-muted-foreground">
          把文档建成可检索的知识库；市场里安装同事上架的库，点一个直接提问，或在对话中随时 @ 它
        </p>
      </div>

      <div className="flex items-center justify-between gap-3">
        <ToggleGroup
          type="single"
          value={tab}
          // 单选组再次点当前项会传空值，忽略它，保持始终有一个页签选中。
          onValueChange={(value) => {
            if (value === "mine" || value === "market") setTab(value)
          }}
          aria-label="知识库范围"
          className="gap-1 rounded-[10px] bg-muted p-1"
        >
          {(
            [
              { id: "mine", label: "我的库" },
              { id: "market", label: "市场" },
            ] as const
          ).map((item) => (
            <ToggleGroupItem
              key={item.id}
              value={item.id}
              className={cn(
                "h-auto min-w-0 gap-0 rounded-[8px] px-3.5 py-1.5 text-[13px] transition-colors",
                tab === item.id
                  ? "bg-card font-medium text-foreground shadow-[var(--swf-shadow-raised)] hover:bg-card data-[state=on]:bg-card"
                  : "font-normal text-muted-foreground hover:bg-transparent hover:text-foreground",
              )}
            >
              {item.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {tab === "mine" ? (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="flex shrink-0 items-center gap-1.5 rounded-[10px] bg-primary px-3.5 py-2 text-[13px] text-primary-foreground"
          >
            <CirclePlus size={13} aria-hidden="true" />
            新建知识库
          </button>
        ) : null}
      </div>

      {loading ? (
        <div className={catalogCardGridClass}>
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={`kb-skeleton-${index}`}
              className="h-[132px] animate-pulse rounded-xl border border-border bg-card"
              aria-hidden="true"
            />
          ))}
        </div>
      ) : errored ? (
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>知识库列表暂时无法读取</p>
          <button
            type="button"
            onClick={retry}
            className="rounded-md border border-border px-3 py-1 text-foreground"
          >
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[hsl(var(--swf-border-strong))] px-6 py-14 text-center">
          {tab === "mine" ? (
            <BookOpen size={22} className="mx-auto text-muted-foreground" aria-hidden="true" />
          ) : (
            <Store size={22} className="mx-auto text-muted-foreground" aria-hidden="true" />
          )}
          <p className="mt-3 text-sm font-medium text-foreground">
            {tab === "mine" ? "还没有可用的知识库" : "市场里还没有上架的知识库"}
          </p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {tab === "mine"
              ? "点右上角「新建知识库」建一个，或去市场安装同事上架的库"
              : "同事把知识库上架并通过审核后，这里就能看到"}
          </p>
        </div>
      ) : !visible.length ? (
        <p className="text-sm text-muted-foreground">这一分类下没有知识库</p>
      ) : (
        <div className={catalogCardGridClass}>
          {visible.map((kb) => (
            <KnowledgeBaseCard
              key={kb.id}
              kb={kb}
              market={tab === "market"}
              pinned={pins.isPinned(String(kb.id))}
              onTogglePin={() => pins.toggle(String(kb.id))}
              installing={installMutation.isPending && installMutation.variables === kb.id}
              disabled={installMutation.isPending}
              onOpen={() => {
                if (canOpenKnowledgeDocuments(kb)) {
                  navigate(`/knowledge/${kb.id}`)
                  return
                }
                if (tab === "market" && kb.installed !== true) {
                  if (!installMutation.isPending) installKb(kb)
                  return
                }
                navigate(chatHref(kb))
              }}
              onAsk={() => {
                if (tab === "market" && kb.installed !== true) installKb(kb)
                else navigate(chatHref(kb))
              }}
            />
          ))}
        </div>
      )}

      <KbSettingsDialog
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={() => {
          setCreating(false)
          void queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.list })
        }}
      />
      </div>
    </div>
  )
}

function KnowledgeBaseCard({
  kb,
  market,
  pinned,
  onTogglePin,
  installing,
  disabled,
  onOpen,
  onAsk,
}: {
  kb: KnowledgeBase
  market: boolean
  pinned: boolean
  onTogglePin: () => void
  installing: boolean
  disabled: boolean
  onOpen: () => void
  onAsk: () => void
}) {
  const visibility = !market && kb.visibility ? VISIBILITY_LABELS[kb.visibility] : undefined
  const summary = indexSummary(kb)
  const needInstall = market && kb.installed !== true
  const askLabel = installing
    ? "安装中…"
    : needInstall
      ? "安装并提问"
      : market
        ? "去提问"
        : kb.installed === true
          ? "查看与提问"
          : "管理与提问"
  return (
    <article
      className="group flex cursor-pointer flex-col gap-3 rounded-xl border border-border bg-card p-[18px] text-left"
      onClick={onOpen}
    >
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted">
          <BookOpen size={17} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground">
          {kb.name}
        </span>
        <PinButton pinned={pinned} onToggle={onTogglePin} />
        {visibility ? (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            <visibility.Icon size={10} aria-hidden="true" />
            {visibility.label}
          </span>
        ) : null}
        {market && kb.installed === true ? (
          <span className="shrink-0 rounded-full bg-[hsl(var(--swf-success-soft))] px-2 py-0.5 text-[11px] text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)]">
            已安装
          </span>
        ) : null}
      </div>
      <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-muted-foreground">
        {kb.description?.trim() || "暂无描述"}
      </p>
      <div className="flex w-full items-center gap-2 text-[12px] text-[hsl(var(--swf-disabled-foreground))]">
        <span className="truncate">
          {market && kb.owner_name ? `${kb.owner_name} · ` : ""}
          {summary}
        </span>
        <button
          type="button"
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            onAsk()
          }}
          title={needInstall ? `安装「${kb.name}」并提问` : `在对话中提问「${kb.name}」`}
          className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground hover:text-foreground disabled:opacity-60"
        >
          {installing ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : needInstall ? (
            <Download size={13} aria-hidden="true" />
          ) : (
            <MessageSquarePlus size={13} aria-hidden="true" />
          )}
          {askLabel}
        </button>
      </div>
    </article>
  )
}
