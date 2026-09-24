import {
  getContextDisplayState,
  getContextGroupDisplayState,
  type ContextProjectionData,
} from "@blade-hq/agent-client/internal"
import { ChevronDown, Layers3 } from "lucide-react"

export interface ContextCardProps {
  context: ContextProjectionData
  className?: string
}

/** Business-facing Context summary. Native details keeps every card collapsed by default. */
export function ContextCard({ context, className }: ContextCardProps) {
  const display = getContextDisplayState(context)
  return (
    <details
      className={`blade-chat-context-card group/context-card overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm ${className ?? ""}`}
    >
      <summary className="blade-chat-context-summary flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
        <Layers3
          size={15}
          className="blade-chat-context-icon shrink-0 text-[hsl(var(--muted-foreground))]"
          aria-hidden="true"
        />
        <span className="blade-chat-context-copy min-w-0 flex-1">
          <span className="blade-chat-context-title block font-medium text-[hsl(var(--foreground))]">
            {display.title}
          </span>
          <span className="blade-chat-context-status block truncate text-xs text-[hsl(var(--muted-foreground))]">
            {display.summary}
          </span>
        </span>
        <ChevronDown
          size={14}
          // 180ms + cubic-bezier(0.25,0.1,0.25,1)：跟 apps/web 同名组件的
          // --motion-duration-base / --motion-ease-enter 数值保持一致（这个包独立发布，
          // 没有内部 app 的 CSS 变量可用，只能各自写字面量）。
          className="blade-chat-context-chevron shrink-0 text-[hsl(var(--muted-foreground))] transition-transform duration-[180ms] ease-[cubic-bezier(0.25,0.1,0.25,1)] group-open/context-card:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="blade-chat-context-detail border-t border-[hsl(var(--border))] px-3 py-2.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
        {display.detail}
      </div>
    </details>
  )
}

export interface ContextGroupCardProps {
  contexts: readonly ContextProjectionData[]
  className?: string
}

/**
 * 一批上下文注入折叠成一行。会话首轮会一次注入十几个原子，一条一张卡片会把
 * 真正的对话挤出屏幕。
 *
 * 单条和多条**共用同一个 details 外壳**，不在数量变化时切换组件：流式时第二条
 * 到达会让这一行从单条变成多条，组件类型一换 React 就重挂 <details>，
 * 用户刚展开的行会被收起来。同理，key 由调用方按组内第一条给，不能带数量。
 */
export function ContextGroupCard({ contexts, className }: ContextGroupCardProps) {
  if (contexts.length === 0) return null
  const single = contexts.length === 1 ? getContextDisplayState(contexts[0]) : null
  const group = single ? null : getContextGroupDisplayState(contexts)
  return (
    <details className={`blade-chat-context-card group/context-group overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm ${className ?? ""}`}>
      <summary className="blade-chat-context-summary flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
        <Layers3
          size={15}
          className="blade-chat-context-icon shrink-0 text-[hsl(var(--muted-foreground))]"
          aria-hidden="true"
        />
        <span className="blade-chat-context-copy min-w-0 flex-1">
          <span className="blade-chat-context-title block font-medium text-[hsl(var(--foreground))]">
            {single ? single.title : `${group?.title} · ${group?.count} 项`}
          </span>
          <span className="blade-chat-context-status block truncate text-xs text-[hsl(var(--muted-foreground))]">
            {single ? single.summary : group?.summary}
          </span>
        </span>
        <ChevronDown
          size={14}
          className="blade-chat-context-chevron shrink-0 text-[hsl(var(--muted-foreground))] transition-transform duration-[180ms] ease-[cubic-bezier(0.25,0.1,0.25,1)] group-open/context-group:rotate-180"
          aria-hidden="true"
        />
      </summary>
      {single ? (
        <div className="blade-chat-context-detail border-t border-[hsl(var(--border))] px-3 py-2.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {single.detail}
        </div>
      ) : (
        <div className="blade-chat-context-group-items flex flex-col gap-1.5 border-t border-[hsl(var(--border))] p-2">
          {contexts.map((context) => (
            <ContextCard
              key={`${context.context_kind}:${context.context_key}`}
              context={context}
            />
          ))}
        </div>
      )}
    </details>
  )
}
