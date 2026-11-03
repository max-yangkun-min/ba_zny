import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { Subscription } from '../server/event-subscriptions';

export function EventSubscriptions() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ['channelEvents', 'subscriptions'], queryFn: () => api.subscriptions.query() });
  const save = useMutation({ mutationFn: (rule: Subscription) => api.saveSubscription.mutate({ ...rule, enabled: !rule.enabled }), onSuccess: () => client.invalidateQueries({ queryKey: ['channelEvents'] }) });
  return <section aria-label="事件订阅"><h3>关注的事件</h3>
    {list.error && <p role="alert">{list.error.message}</p>}
    {list.data?.length === 0 && <p>可以让助手为你设置关注条件，事件会送给对应负责人。</p>}
    {list.data?.map(rule => <article className="event-card" key={rule.id}><strong>{rule.sourceRef}</strong><p>{rule.condition.semantic || (rule.condition.code ? '已设置筛选规则' : '接收此来源的事件')}</p><button disabled={save.isPending} onClick={() => save.mutate(rule)}>{rule.enabled ? '暂停关注' : '恢复关注'}</button></article>)}
    {save.error && <p role="alert">{save.error.message}</p>}
  </section>;
}
