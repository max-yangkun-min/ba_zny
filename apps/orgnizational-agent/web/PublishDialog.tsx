import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint } from '../shared/blueprint';
import type { BlueprintSummary } from '../shared/summary';
import { api } from './api';

interface Selected { memberId: string; role: string }

export function PublishDialog({ blueprint, open, onClose, onPublished }: {
  blueprint: Blueprint;
  open: boolean;
  onClose: () => void;
  onPublished: (summary: BlueprintSummary) => void;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Record<string, Selected>>({});
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const opened = useRef(false);
  const members = useQuery({
    queryKey: ['org', 'members'],
    queryFn: () => api.org.members.query({}),
    enabled: open,
  });

  useEffect(() => {
    if (!open) { opened.current = false; return; }
    if (opened.current) return;
    opened.current = true;
    setError('');
    setSearch('');
    setSelected(Object.fromEntries((blueprint.assignees ?? []).map(item => [item.memberId, { memberId: item.memberId, role: item.role || '成员' }])));
    // 只在打开时取一次初值；预览轮询会不断产生新的数组引用，不能跟着重置选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const publish = useMutation({
    mutationFn: () => api.workbench.publishTo.mutate({ id: blueprint.id, assignees: Object.values(selected) }),
    onSuccess: summary => {
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      void queryClient.invalidateQueries({ queryKey: ['blueprint', blueprint.id] });
      void queryClient.invalidateQueries({ queryKey: ['org', 'members'] });
      onPublished(summary);
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '发布失败'),
  });

  if (!open) return null;

  const keyword = search.trim().toLowerCase();
  const people = (members.data?.people ?? []).filter(person => !keyword || `${person.displayName} ${person.username}`.toLowerCase().includes(keyword));
  const count = Object.keys(selected).length;

  const toggle = (person: { id: string; displayName: string }) => {
    if (person.id === blueprint.source.authorId) return;
    setSelected(current => {
      const next = { ...current };
      if (next[person.id]) delete next[person.id];
      else next[person.id] = { memberId: person.id, role: '成员' };
      return next;
    });
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal publish-modal" onClick={event => event.stopPropagation()}>
        <div className="modal-hd">
          <div><h2>发布「{blueprint.name}」</h2><p>发布后，选中的组织成员登录就能在「我的工作台」看到它。</p></div>
          <button className="close" onClick={onClose}>×</button>
        </div>

        <div className="publish-tools">
          <input className="member-search" placeholder="搜索姓名或账号" value={search} onChange={event => setSearch(event.target.value)} autoFocus />
          <button className="btn sm" disabled={members.isFetching} onClick={() => void members.refetch()}>{members.isFetching ? '刷新中…' : '刷新'}</button>
          <span className="publish-count">已选 {count} 人</span>
        </div>

        {members.data?.error ? <div className="login-error">{members.data.error}</div> : null}
        <div className="publish-list">
          {members.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取组织成员…</div> : null}
          {!members.isPending && !people.length ? <div className="empty" style={{ padding: 24 }}>没有可发布的人。</div> : null}
          {people.map(person => (
            <label className={`publish-person${selected[person.id] ? ' on' : ''}`} key={person.id}>
              <input type="checkbox" checked={Boolean(selected[person.id])} disabled={person.id === blueprint.source.authorId} onChange={() => toggle(person)} />
              <i>{person.displayName.slice(0, 1)}</i>
              <span className="publish-name"><b>{person.displayName}</b><em>{person.username}</em></span>
              <span className="publish-role">{person.roles.join(' / ') || '成员'}</span>
              <span className={person.linked ? 'publish-linked' : 'publish-unlinked'}>{person.id === blueprint.source.authorId ? '创建人' : person.linked ? '已加入' : '未登录'}</span>
            </label>
          ))}
        </div>

        {error ? <div className="login-error" style={{ marginTop: 10 }}>{error}</div> : null}
        <div className="modal-ft">
          <span>创建人默认分配且不可移除；其他成员按需勾选。</span>
          <div>
            <button className="btn" onClick={onClose}>取消</button>
            <button className="btn pri" disabled={!count || publish.isPending} onClick={() => publish.mutate()}>{publish.isPending ? '发布中…' : '确认发布'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
