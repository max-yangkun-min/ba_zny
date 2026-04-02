import type { KnowledgeResource } from "@agent/core"

const MOCK_KNOWLEDGES: KnowledgeResource[] = [
  {
    id: "knowledge-dify-rag",
    name: "Dify RAG 知识检索",
    description: "面向客服与运营的知识库，支持多模态文本检索与归档。",
    tags: ["dify", "rag", "检索增强"],
    type: "knowledge",
    subtype: "dify",
    config: {
      base_url: "https://dify.example.com/v1/knowledge",
      api_key: "sk-dify-xxxxx",
      kg_name: "rag_knowledge_center",
    },
  },
]

function statusBadge() {
  return {
    label: "健康",
    dot: "bg-emerald-400",
    wrapper: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
  }
}

export function KnowledgePage() {
  const status = statusBadge()

  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">知识库管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建知识库
          </button>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          {MOCK_KNOWLEDGES.map((knowledge) => {
            const config = knowledge.config as { base_url?: string }

            return (
              <article
                key={knowledge.id}
                className="flex min-h-[200px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-white">{knowledge.name}</h3>
                    <span className="inline-flex items-center rounded-full border border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] px-2.5 py-1 text-[11px] text-[hsl(var(--studio-primary))]">
                      {knowledge.subtype === "dify" ? "Dify" : knowledge.subtype}
                    </span>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${status.wrapper}`}
                  >
                    <span className={`size-2 rounded-full ${status.dot}`} />
                    {status.label}
                  </span>
                </div>

                <p className="mb-3 text-xs text-white/65">{knowledge.description}</p>

                <div className="mb-2 text-xs text-white/75">API 地址</div>
                <p className="text-xs text-white/80">{config.base_url}</p>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
