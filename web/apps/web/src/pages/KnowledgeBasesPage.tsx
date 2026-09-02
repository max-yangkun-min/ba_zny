import { BookOpen, Globe, Lock, MessageSquarePlus, Users } from "lucide-react"
import { useLocation } from "wouter"
import type { KnowledgeBase } from "@/agent/schemas/knowledge-base"
import { useKnowledgeBases } from "@/agent/hooks/use-registry"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 知识库页：blade_hub 知识库列表的极简展示（经 /api-registry/kb 只读透传）。
 * 定位是"看到有哪些库、直接拿去问"，不做增删改——那些能力留在能力中心。
 */
export function KnowledgeBasesPage() {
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
      // 桌面用 desktopSidebarMode（理由同 HomePage：不继承聊天页的临时收起）。
      // 窄屏必须用实时 sidebarMode：UnifiedShell 的 compact effect 会把它置成
      // rail，受控值不跟着变的话汉堡按钮永远不出现，侧栏塌成一条不可用的窄缝
      // （HomePage 没这个问题是因为它窄屏走 MobileHomePage，从不渲染本壳）。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
        <div className="mx-auto max-w-5xl px-8 py-9">
          <KnowledgeBasesContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

const VISIBILITY_LABELS: Record<string, { label: string; Icon: typeof Lock }> = {
  private: { label: "私有", Icon: Lock },
  shared: { label: "共享", Icon: Users },
  public: { label: "公开", Icon: Globe },
}

function indexSummary(kb: KnowledgeBase): string {
  const total = kb.doc_count
  if (typeof total !== "number") return ""
  if (typeof kb.ready_count === "number") return `${kb.ready_count}/${total} 份文档已索引`
  return `${total} 份文档`
}

export function KnowledgeBasesContent() {
  const [, navigate] = useLocation()
  const { data, loading, error, refetch } = useKnowledgeBases()

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-[22px] font-semibold text-[hsl(var(--foreground))]">知识库</h1>
        <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
          把文件夹变成可检索的知识库；点击一个库直接开始提问，或在对话中随时 @ 它
        </p>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={`kb-skeleton-${index}`}
              className="h-[132px] animate-pulse rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
              aria-hidden="true"
            />
          ))}
        </div>
      ) : error ? (
        <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
          <p>知识库列表暂时无法读取</p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
          >
            重试
          </button>
        </div>
      ) : data.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[hsl(var(--swf-border-strong))] px-6 py-14 text-center">
          <BookOpen size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">还没有可用的知识库</p>
          <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">
            在能力中心创建知识库并上传文档后，这里就能看到
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((kb) => (
            <KnowledgeBaseCard key={kb.id} kb={kb} onAsk={() => navigate(`/chat?kb=${kb.id}`)} />
          ))}
        </div>
      )}
    </div>
  )
}

function KnowledgeBaseCard({ kb, onAsk }: { kb: KnowledgeBase; onAsk: () => void }) {
  const visibility = kb.visibility ? VISIBILITY_LABELS[kb.visibility] : undefined
  const summary = indexSummary(kb)
  return (
    <button
      type="button"
      onClick={onAsk}
      title={`在对话中提问「${kb.name}」`}
      className="group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)]"
    >
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[hsl(var(--muted))]">
          <BookOpen size={17} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
          {kb.name}
        </span>
        {visibility ? (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <visibility.Icon size={10} aria-hidden="true" />
            {visibility.label}
          </span>
        ) : null}
      </div>
      <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">
        {kb.description?.trim() || "暂无描述"}
      </p>
      <div className="flex w-full items-center gap-2 text-[12px] text-[hsl(var(--swf-disabled-foreground))]">
        <span>{summary}</span>
        <span className="ml-auto flex items-center gap-1 text-[hsl(var(--muted-foreground))] transition-colors group-hover:text-[hsl(var(--foreground))]">
          <MessageSquarePlus size={13} aria-hidden="true" />
          去提问
        </span>
      </div>
    </button>
  )
}
