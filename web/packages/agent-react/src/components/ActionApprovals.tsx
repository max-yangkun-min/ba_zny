import { Badge } from '@blade-hq/ui/components/badge'
import { Button } from '@blade-hq/ui/components/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@blade-hq/ui/components/collapsible'
import { reconcileApprovals, type ActionApproval, type BladeClient } from '@blade-hq/agent-client'
import { AlertTriangle, Check, ChevronDown, LoaderCircle, ShieldCheck, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { randomId } from '../lib/random-id'
import { cn } from '../lib/utils'
import { VISIBLE_SOURCE_LIMIT, buildApprovalCardView, type SourceDisplayItem } from './action-approval-format'

const labels: Record<ActionApproval['state'], string> = { pending: '待你确认', approved: '已同意，等待执行', executing: '正在执行', succeeded: '已取得执行回执', failed: '执行失败', uncertain: '结果尚未确认，请勿重复发送', rejected: '已拒绝', expired: '已到期，可重新申请', cancelled: '已取消' }

/** Feedback after a conflicting decision has been checked against durable state. */
export function approvalDecisionMessage(state: ActionApproval['state'], approve: boolean): string {
  if (approve ? ['approved', 'executing', 'succeeded'].includes(state) : state === 'rejected') return ''
  return state === 'pending' ? '确认内容已变化，请核对最新卡片后再决定。' : '这项操作已被处理，请查看卡片的最新状态。'
}

export interface ActionApprovalsProps {
  client: BladeClient
  sessionId?: string
  decide?: (approval: ActionApproval, approve: boolean) => Promise<unknown>
}

/** All hosts use authoritative durable snapshots for live display and refresh. */
export function ActionApprovals({ client, sessionId, decide }: ActionApprovalsProps) {
  const observed = useRef<ActionApproval[]>([])
  const generation = useRef(0)
  const scope = useRef(0) // Bumped when client/session changes; stale submissions must not write into the new scope.
  const [items, setItems] = useState<ActionApproval[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try { const request = ++generation.current; const rows = await reconcileApprovals(client.approvals, observed.current.filter(a => ['pending','approved','executing'].includes(a.state)), sessionId); if (active && request === generation.current) { observed.current=rows; setItems(rows); setError('') } }
      catch { /* Keep last durable snapshot during a transient reconnect. */ }
      if (active) timer = setTimeout(load, 3000)
    }
    ++scope.current; observed.current=[]; setItems([]); void load()
    return () => { active = false; clearTimeout(timer) }
  }, [client, sessionId])
  const submit = async (item: ActionApproval, approve: boolean) => {
    const mine = scope.current
    ++generation.current; setBusy(item.id); setError('')
    try {
      if (decide) await decide(item, approve)
      else await client.approvals.decide(item.id, { approve, expected_revision: item.revision, payload_digest: item.digest, decision_request_id: randomId() })
      const rows=await reconcileApprovals(client.approvals, observed.current.filter(a => ['pending','approved','executing'].includes(a.state)), sessionId)
      if (mine !== scope.current) return
      observed.current=rows; setItems(rows)
    } catch (error) {
      if (mine !== scope.current) return
      const status = (error as { status?: number })?.status
      if (status === 409) {
        try {
          const latest = await client.approvals.get(item.id)
          if (mine !== scope.current) return
          ++generation.current
          setItems(rows => { const updated=rows.map(row => row.id === latest.id && row.revision <= latest.revision ? latest : row); observed.current=updated; return updated })
          setError(approvalDecisionMessage(latest.state, approve))
        } catch { if (mine === scope.current) setError('暂时无法刷新确认记录，请刷新页面核对决定是否已保存。') }
      } else setError(status === 403 ? '只有所有者本人可以决定，请使用本人账号重新登录。' : '暂时无法确认决定是否已保存，请刷新确认记录后核对。')
    } finally { setBusy('') }
  }
  if (!items.length) return null
  return (
    <section aria-label="外部操作确认" className="max-h-96 space-y-2.5 overflow-y-auto border-b border-border bg-muted/20 px-4 py-3">
      {items.map(item => <ActionApprovalCard key={item.id} item={item} busy={!!busy} onDecide={approve => submit(item, approve)} />)}
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
    </section>
  )
}

export interface ActionApprovalCardProps { item: ActionApproval; busy: boolean; onDecide: (approve: boolean) => Promise<unknown> }

const badgeStyles: Partial<Record<ActionApproval['state'], string>> = {
  pending: 'border-[hsl(var(--swf-warning,38_92%_42%)/0.35)] bg-[hsl(var(--swf-warning,38_92%_42%)/0.12)] text-[hsl(var(--swf-warning,38_92%_42%))]',
  uncertain: 'border-[hsl(var(--swf-warning,38_92%_42%)/0.35)] bg-[hsl(var(--swf-warning,38_92%_42%)/0.12)] text-[hsl(var(--swf-warning,38_92%_42%))]',
  approved: 'border-[hsl(var(--swf-info,213_90%_42%)/0.35)] bg-[hsl(var(--swf-info,213_90%_42%)/0.12)] text-[hsl(var(--swf-info,213_90%_42%))]',
  executing: 'border-[hsl(var(--swf-info,213_90%_42%)/0.35)] bg-[hsl(var(--swf-info,213_90%_42%)/0.12)] text-[hsl(var(--swf-info,213_90%_42%))]',
  succeeded: 'border-[hsl(var(--swf-success,135_60%_32%)/0.35)] bg-[hsl(var(--swf-success,135_60%_32%)/0.12)] text-[hsl(var(--swf-success,135_60%_32%))]',
  failed: 'border-[hsl(var(--swf-danger,358_68%_46%)/0.35)] bg-[hsl(var(--swf-danger,358_68%_46%)/0.12)] text-[hsl(var(--swf-danger,358_68%_46%))]',
}

function renderSourceRow(src: SourceDisplayItem) {
  return (
    <li key={src.key} className="rounded-lg bg-muted/40 px-3 py-2 text-xs leading-relaxed break-words text-foreground [overflow-wrap:anywhere]">
      {src.summary !== undefined ? <><span className="font-medium text-muted-foreground">来自 {src.label}：</span><span>{src.summary}</span></> : <span className="text-muted-foreground">{src.label}</span>}
    </li>
  )
}

export function ActionApprovalCard({ item, busy, onDecide }: ActionApprovalCardProps) {
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [formattedExpanded, setFormattedExpanded] = useState(false)
  const [moreSourcesOpen, setMoreSourcesOpen] = useState(false)
  const [pendingChoice, setPendingChoice] = useState<boolean | null>(null)
  useEffect(() => { if (!busy) setPendingChoice(null) }, [busy])

  const view = useMemo(() => buildApprovalCardView(item), [item])
  const visibleSources = view.sourceItems.slice(0, VISIBLE_SOURCE_LIMIT)
  const extraSources = view.sourceItems.slice(VISIBLE_SOURCE_LIMIT)
  const canDecide = item.state === 'pending' && item.expires_at > Date.now()

  return (
    <article data-approval-id={item.id} className="action-approval-card space-y-3.5 rounded-xl border border-border bg-card p-4 text-left text-sm text-foreground shadow-xs">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 text-base font-semibold leading-snug break-words text-foreground">{view.title}</h3>
        <Badge variant="outline" className={cn('h-6 gap-1.5 px-2.5 text-xs font-medium', badgeStyles[item.state] ?? 'border-border bg-muted text-muted-foreground')}>
          {item.state === 'executing' ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> : <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />}
          <span>{labels[item.state]}</span>
        </Badge>
      </header>

      <div className={cn('flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs leading-relaxed', view.elevatedPrompt ? 'border-[hsl(var(--swf-warning,38_92%_42%)/0.35)] bg-[hsl(var(--swf-warning,38_92%_42%)/0.1)] text-[hsl(var(--swf-warning,38_92%_42%))]' : 'border-[hsl(var(--swf-info,213_90%_42%)/0.28)] bg-[hsl(var(--swf-info,213_90%_42%)/0.08)] text-[hsl(var(--swf-info,213_90%_42%))]')}>
        {view.elevatedPrompt ? <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" /> : <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 font-medium break-words">{view.originPromptText}</span>
      </div>

      {view.recipientNameMissing && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 font-medium text-amber-700 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>无法确认具体收件人名称</span>
        </div>
      )}

      {view.metadataRows.length > 0 && (
        <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs leading-relaxed">
          {view.metadataRows.map(row => (
            <div key={row.label} className="contents">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 font-medium break-words text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {view.hasBody && (
        <div className="rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
          <div className="mb-1 text-xs font-medium text-muted-foreground">发送内容</div>
          <div className={cn('relative', view.isLongBody && !bodyExpanded && 'max-h-36 overflow-hidden')}>
            <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">{view.body}</div>
            {view.isLongBody && !bodyExpanded && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-card/90 to-transparent" />}
          </div>
          {view.isLongBody && (
            <button type="button" aria-expanded={bodyExpanded} onClick={() => setBodyExpanded(prev => !prev)} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
              <span>{bodyExpanded ? '收起全文' : '展开全文'}</span>
              <ChevronDown className={cn('size-3.5 transition-transform', bodyExpanded && 'rotate-180')} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {view.formattedBody && (
        <section aria-label="带格式正文" className="rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
          <div className="mb-1 text-xs font-medium text-muted-foreground">带格式正文</div>
          <div className={cn('relative', view.isLongFormattedBody && !formattedExpanded && 'max-h-36 overflow-hidden')}>
            <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">{view.formattedBody}</div>
            {view.isLongFormattedBody && !formattedExpanded && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-card/90 to-transparent" />}
          </div>
          {view.isLongFormattedBody && (
            <button type="button" aria-expanded={formattedExpanded} onClick={() => setFormattedExpanded(prev => !prev)} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
              <span>{formattedExpanded ? '收起带格式正文' : '展开带格式正文'}</span>
              <ChevronDown className={cn('size-3.5 transition-transform', formattedExpanded && 'rotate-180')} aria-hidden="true" />
            </button>
          )}
        </section>
      )}

      {!view.hasBody && view.detailRows.length > 0 && (
        <div className="rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">操作内容</div>
          <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs leading-relaxed">
            {view.detailRows.map(row => (
              <div key={row.key} className="contents">
                <dt className="break-words text-muted-foreground">{row.label}</dt>
                <dd className="min-w-0 break-words text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {view.sourceItems.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">来源消息</div>
          <ul className="space-y-1.5">{visibleSources.map(renderSourceRow)}</ul>
          {extraSources.length > 0 && (
            <Collapsible open={moreSourcesOpen} onOpenChange={setMoreSourcesOpen}>
              <CollapsibleContent><ul className="space-y-1.5 pt-1">{extraSources.map(renderSourceRow)}</ul></CollapsibleContent>
              <CollapsibleTrigger asChild>
                <button type="button" className="mt-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
                  <span>{moreSourcesOpen ? `收起其余 ${extraSources.length} 条消息` : `另有 ${extraSources.length} 条相关消息`}</span>
                  <ChevronDown className={cn('size-3.5 transition-transform', moreSourcesOpen && 'rotate-180')} aria-hidden="true" />
                </button>
              </CollapsibleTrigger>
            </Collapsible>
          )}
        </div>
      )}

      {view.cleanedError && <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-relaxed break-words text-destructive">{view.cleanedError}</p>}

      <footer className="space-y-3 border-t border-border/70 pt-2.5">
        <div className="text-xs text-muted-foreground">申请于 {view.createdText} · 有效期至 {view.expiresText}</div>
        {canDecide && (
          <div className="flex flex-wrap items-center gap-2.5">
            <Button type="button" variant="default" size="lg" disabled={busy} onClick={() => { setPendingChoice(true); void onDecide(true) }} className="min-w-24 px-4">
              {busy && pendingChoice === true ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
              <span>可以</span>
            </Button>
            <Button type="button" variant="outline" size="lg" disabled={busy} onClick={() => { setPendingChoice(false); void onDecide(false) }} className="min-w-24 px-4">
              {busy && pendingChoice === false ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <X className="size-4" aria-hidden="true" />}
              <span>不行</span>
            </Button>
          </div>
        )}
        {busy && <output className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /><span>正在保存决定…</span></output>}
      </footer>
    </article>
  )
}
