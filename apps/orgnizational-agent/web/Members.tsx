import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

export function Members({ workbench }: { workbench?: { id: string; name: string } | null }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const members = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const teams = useQuery({ queryKey: ['teams', 'roster'], queryFn: () => api.team.roster.query() });
  const refresh = useMutation({
    mutationFn: () => api.org.members.query({ refresh: true }),
    onSuccess: data => queryClient.setQueryData(['org', 'members'], data),
  });
  const data = members.data;
  const people = (data?.people ?? []).filter(person => {
    const keyword = search.trim().toLowerCase();
    return !keyword || `${person.displayName} ${person.username}`.toLowerCase().includes(keyword);
  });

  return (
    <div className="spane on" id="st-members">
      <div className="wb-head">
        <div>
          <h1>成员与岗位</h1>
          <p>{workbench ? `「${workbench.name}」的成员；团队和工作台标签用于快速了解成员归属。` : '查看组织里所有成员的团队和工作台归属。'}</p>
        </div>
        <button className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? '刷新中…' : '刷新组织成员'}
        </button>
      </div>

      <div className="member-bar">
        <input className="member-search" placeholder="搜索姓名或账号" value={search} onChange={event => setSearch(event.target.value)} />
        <span className="member-meta">
          {data?.syncedAt ? `最近同步 ${new Date(data.syncedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '尚未同步'}
          {data?.stale ? ' · 显示上次缓存' : ''}
        </span>
      </div>

      {data?.error ? <div className="login-error" style={{ marginBottom: 12 }}>{data.error}</div> : null}
      {members.isError ? <div className="login-error" style={{ marginBottom: 12 }}>{members.error instanceof Error ? members.error.message : '读取组织成员失败'}</div> : null}

      <div className="members-table">
        <div className="members-row head">
          <span>成员</span><span>账号</span><span>所属团队</span><span>所属工作台</span>
        </div>
        {members.isPending ? <div className="empty" style={{ padding: 28 }}>正在读取成员…</div> : null}
        {!members.isPending && !people.length && !data?.error ? <div className="empty" style={{ padding: 28 }}>组织里还没有可显示的成员。</div> : null}
        {people.map(person => (
          <div className="members-row" key={person.id}>
            <span className="member-name"><i>{person.displayName.slice(0, 1)}</i><b>{person.displayName}</b></span>
            <span className="member-account">{person.username}</span>
            <span className="member-labels">
              {(teams.data?.byUser[person.id] ?? []).length
                ? teams.data!.byUser[person.id].map(team => <em className="member-label" key={team.id}>{team.name}{team.role === 'owner' || team.role === 'admin' ? ' · 管理员' : ''}</em>)
                : <span className="member-none">未加入团队</span>}
            </span>
            <span className="member-labels">
              {person.workbenches.length
                ? person.workbenches.map(item => <em className="member-label workbench" key={item.id}>{item.name}{item.role ? ` · ${item.role}` : ''}</em>)
                : <span className="member-none">未加入工作台</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
