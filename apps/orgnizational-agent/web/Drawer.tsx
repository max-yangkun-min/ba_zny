import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint, WorkItem } from './types';
import { deriveBaton, ruleOf } from '../shared/blueprint';
import { Baton } from './ui';
import { api } from './api';


function Draft({ text, day, edited, onDay }: { text: string; day: string; edited: boolean; onDay: (value: string) => void }) {
  const tokens = text.split(/(\[\[[^\]]+\]\]|\{\{[^}]+\}\})/g).filter(Boolean);
  return (
    <div className="draft">
      {tokens.map((token, index) => {
        if (token.startsWith('[[') && token.endsWith(']]')) return <span className="kf" key={index}>{token.slice(2, -2)}</span>;
        if (token.startsWith('{{') && token.endsWith('}}')) {
          return (
            <span
              className={`kt${edited ? ' ed' : ''}`}
              key={index}
              contentEditable
              suppressContentEditableWarning
              onBlur={event => onDay(event.currentTarget.textContent ?? '')}
            >
              {edited ? day : token.slice(2, -2)}
            </span>
          );
        }
        return <span key={index}>{token}</span>;
      })}
    </div>
  );
}

export function Drawer({ item, blueprint, onClose, onApprove, onExternalConfirm }: {
  item: WorkItem | null;
  blueprint: Blueprint;
  onClose: () => void;
  onApprove: (id: string) => void;
  onExternalConfirm?: (chainId: string, nodeId: string) => void;
}) {
  const [edited, setEdited] = useState(false);
  const [day, setDay] = useState(item?.draft?.day ?? '周四下午');
  const [linkNote, setLinkNote] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const queryClient = useQueryClient();
  const seen = useRef(new Set<string>());
  const confirmations = useQuery({
    queryKey: ['external', blueprint.id, item?.id],
    queryFn: () => api.external.list.query({ workbenchId: blueprint.id, itemId: item!.id }),
    enabled: Boolean(item),
    refetchInterval: 3000,
  });
  const createLink = useMutation({
    mutationFn: (input: { chainId: string; nodeId: string; actor: string; role: string }) => api.external.createLink.mutate({
      workbenchId: blueprint.id, workbenchName: blueprint.name, itemId: item!.id, itemTitle: item!.title, ...input,
    }),
    onSuccess: ({ url, webhook }) => {
      setLinkUrl(url);
      setWebhookUrl(webhook);
      setLinkNote('外部确认链接已生成，发给对方即可；也可以直接复制');
      void navigator.clipboard?.writeText(url).catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ['external', blueprint.id, item?.id] });
    },
  });
  const manualConfirm = useMutation({
    mutationFn: (input: { chainId: string; nodeId: string; actor: string; role: string }) => api.external.manual.mutate({
      workbenchId: blueprint.id, workbenchName: blueprint.name, itemId: item!.id, itemTitle: item!.title, ...input,
    }),
    onSuccess: (_result, input) => {
      setLinkNote('已代为确认，流程继续');
      onExternalConfirm?.(input.chainId, input.nodeId);
      void queryClient.invalidateQueries({ queryKey: ['external', blueprint.id, item?.id] });
    },
  });
  const confirmedKeys = new Set((confirmations.data ?? []).filter(entry => entry.status === 'confirmed').map(entry => `${entry.chainId}:${entry.nodeId}`));

  useEffect(() => {
    for (const entry of confirmations.data ?? []) {
      if (entry.status !== 'confirmed' || seen.current.has(entry.id)) continue;
      seen.current.add(entry.id);
      onExternalConfirm?.(entry.chainId, entry.nodeId);
    }
  }, [confirmations.data, onExternalConfirm]);

  if (!item) return <aside className="drawer" />;
  const currentStage = blueprint.flow.stages.find(stage => stage.id === item.stageId);
  const selfRule = item.pending?.humanRuleId
    ? ruleOf(blueprint, item.pending.humanRuleId)
    : currentStage?.human ? ruleOf(blueprint, currentStage.human.gate) : undefined;
  const selfPending = Boolean(item.pending?.humanRuleId);

  const baton = deriveBaton(item, blueprint);
  const rule = baton.side === 'us' && baton.kind === 'human' ? ruleOf(blueprint, baton.ruleId) : undefined;
  const chainBlock = baton.side === 'them' && baton.kind === 'chain' ? baton : undefined;

  return (
    <aside className="drawer on" aria-label="事项详情">
      <button className="close" onClick={onClose} aria-label="关闭">×</button>
      <Baton baton={baton} />
      <h2>{item.title}</h2>
      <div className="sub">
        {item.source}
        {item.probability !== undefined ? <> · 成单概率 <b className="num">{item.probability}%</b></> : null}
        {item.amount ? <> · {item.amount}</> : null}
      </div>

      {rule ? (
        <div className="hand">
          <div className="why">要授权 · {rule.why}（蓝图规则）</div>
          <div className="ask">{rule.ask}</div>
          {item.draft ? (
            <>
              <Draft
                text={item.draft.text}
                day={day}
                edited={edited}
                onDay={value => {
                  const next = value.trim();
                  if (!next) return;
                  setDay(next);
                  setEdited(true);
                }}
              />
              <div className="legend">
                <span><i style={{ background: 'var(--agent-soft)', border: '1px solid #B9C2F2' }} />引用的事实，附来源</span>
                <span><i style={{ background: 'var(--you-soft)', border: '1px solid var(--you)' }} />需要你确认的时间和承诺</span>
              </div>
            </>
          ) : null}
          <div className="acts">
            <button className="btn you" onClick={() => onApprove(item.id)}>{rule.action === 'approve' ? '确认并发送' : '确认'}</button>
            <button className="btn">改一下</button>
            <button className="btn">和助手商量</button>
          </div>
        </div>
      ) : null}

      {chainBlock ? (
        <div className="hand" style={{ borderColor: 'var(--wait-soft)', background: 'var(--panel2)' }}>
          <div className="why" style={{ color: 'var(--ink2)' }}>轮到对方 · 卡在决策链</div>
          <div className="ask">{chainBlock.ask}</div>
          <div className="acts">
            <button className="btn" onClick={onClose}>看决策链</button>
            <button className="btn">提醒我</button>
          </div>
        </div>
      ) : null}

      <section className="sec self-confirm">
        <h4>自己确认（工作台用户）</h4>
        <div className="dc">
          <div className={selfPending ? 'miss' : 'ok'}>
            <b>我（工作台用户）<i className="node-kind">自己</i></b>
            <span>{selfRule?.label ?? (currentStage?.human ? '本步骤人工确认' : '本步骤不需要确认')}</span>
            <em>{selfPending ? '待你确认' : selfRule ? '✓ 已确认' : '无需确认'}</em>
          </div>
        </div>
        {selfPending ? <p className="dc-tip">确认后才会进入下一步；这是工作台用户自己的确认，不是外部卡点。</p> : null}
      </section>

      {blueprint.flow.chains.map(chain => {
        const state = item.chains.find(candidate => candidate.chainId === chain.id);
        const nextNode = chain.nodes.find(node => {
          const status = state?.nodes[node.id] ?? 'unknown';
          return !confirmedKeys.has(`${chain.id}:${node.id}`) && (status === 'unknown' || status === 'identified' || status === 'blocked');
        });
        return (
          <section className="sec" key={chain.id}>
            <h4>{chain.name}</h4>
            <div className="dc">
              {chain.nodes.map(node => {
                const status = state?.nodes[node.id] ?? 'unknown';
                const externallyConfirmed = confirmedKeys.has(`${chain.id}:${node.id}`);
                const done = externallyConfirmed || status === 'contacted' || status === 'engaged' || status === 'approved';
                return (
                  <div className={done ? 'ok' : 'miss'} key={node.id}>
                    <b>{node.actor}{node.kind === 'step' ? <i className="node-kind">环节</i> : node.kind === 'role' ? <i className="node-kind">角色</i> : null}</b>
                    <span>{node.role}</span>
                    <em>
                      {externallyConfirmed ? '✓ 外部已确认'
                        : status === 'approved' ? '✓ 已批准'
                        : done ? (node.kind === 'step' ? '✓ 已完成' : '✓ 已接触')
                        : status === 'blocked' ? '受阻'
                        : node.kind === 'step' ? '还没到这一步' : '还没接触'}
                    </em>
                  </div>
                );
              })}
            </div>
            {nextNode ? (
              <div className="ext-confirm">
                <p className="dc-tip">助手建议：{nextNode.nextAction ?? `先接触${nextNode.actor}`}</p>
                <div className="acts">
                  <button className="btn you sm" disabled={manualConfirm.isPending} onClick={() => manualConfirm.mutate({ chainId: chain.id, nodeId: nextNode.id, actor: nextNode.actor, role: nextNode.role })}>
                    代为确认
                  </button>
                  <button className="btn sm" disabled={createLink.isPending} onClick={() => createLink.mutate({ chainId: chain.id, nodeId: nextNode.id, actor: nextNode.actor, role: nextNode.role })}>
                    生成确认链接 / Webhook
                  </button>
                </div>
                {linkUrl ? (
                  <div className="ext-links">
                    <label>外部确认页<input className="ext-link" readOnly value={linkUrl} onFocus={event => event.currentTarget.select()} /></label>
                    <label>Webhook（外部系统 POST 即确认）<input className="ext-link" readOnly value={webhookUrl} onFocus={event => event.currentTarget.select()} /></label>
                  </div>
                ) : null}
                {linkNote ? <p className="ext-note">{linkNote}</p> : null}
              </div>
            ) : null}
          </section>
        );
      })}

      {item.evidence?.length ? (
        <section className="sec">
          <h4>助手的判断依据</h4>
          <div className="reason">
            {item.evidence.map(entry => (
              <div key={entry.claim}>
                <span>{entry.claim}</span>
                <span className="srcs">{entry.sources.map(source => <span key={source}>{source}</span>)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {item.timeline?.length ? (
        <section className="sec">
          <h4>接力记录</h4>
          <ul className="tl">
            {item.timeline.map(entry => <li key={`${entry.time}-${entry.text}`}><time>{entry.time}</time>{entry.text}</li>)}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
