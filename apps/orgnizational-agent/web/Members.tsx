import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

export function Members({ workbench }: { workbench?: { id: string; name: string } | null }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const members = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const teams = useQuery({ queryKey: ['teams', 'roster'], queryFn: () => api.team.roster.query(), enabled: !workbench });
  const workbenchMembers = useQuery({
    queryKey: ['workbench', 'members', workbench?.id],
    queryFn: () => api.workbench.members.query({ id: workbench!.id }),
    enabled: Boolean(workbench?.id),
  });
  const refresh = useMutation({
    mutationFn: () => api.org.members.query({ refresh: true }),
    onSuccess: data => queryClient.setQueryData(['org', 'members'], data),
  });
  const data = members.data;
  const peopleById = new Map((data?.people ?? []).map(person => [person.id, person]));
  const keyword = search.trim().toLowerCase();
  const scopedRows = (workbenchMembers.data ?? []).map(member => ({
    id: member.member_id,
    name: peopleById.get(member.member_id)?.displayName ?? member.member_id,
    username: peopleById.get(member.member_id)?.username ?? '—',
    role: member.role,
    addedAt: member.added_at,
  })).filter(member => !keyword || `${member.name} ${member.username}`.toLowerCase().includes(keyword));
  const globalRows = (data?.people ?? []).filter(person => !keyword || `${person.displayName} ${person.username}`.toLowerCase().includes(keyword));
  const scoped = Boolean(workbench);

  return (
    <div className="spane on" id="st-members">
      <div className="wb-head">
        <div>
          <h1>{scoped ? '成员与岗位' : '组织成员'}</h1>
          <p>{scoped ? `只显示「${workbench!.name}」的成员和岗位角色。` : '查看组织所有成员及其团队、工作台归属。'}</p>
        </div>
        <button className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? '刷新中…' : '刷新成员信息'}
        </button>
      </div>

      <div className="member-bar">
        <input className="member-search" placeholder="搜索姓名或账号" value={search} onChange={event => setSearch(event.target.value)} />
        <span className="member-meta">
          {data?.syncedAt ? `最近同步 ${new Date(data.syncedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '尚未同步组织信息'}
          {scoped && workbenchMembers.data ? ` · 本工作台 ${workbenchMembers.data.length} 人` : ''}
        </span>
      </div>

      {data?.error ? <div className="login-error" style={{ marginBottom: 12 }}>{data.error}</div> : null}
      {members.isError ? <div className="login-error" style={{ marginBottom: 12 }}>{members.error instanceof Error ? members.error.message : '读取成员信息失败'}</div> : null}
      {scoped && workbenchMembers.isError ? <div className="login-error" style={{ marginBottom: 12 }}>{workbenchMembers.error instanceof Error ? workbenchMembers.error.message : '读取工作台成员失败'}</div> : null}

      {scoped ? (
        <div className="members-table">
          <div className="members-row scoped head"><span>成员</span><span>账号</span><span>工作台角色</span><span>加入时间</span></div>
          {workbenchMembers.isPending ? <div className="empty" style={{ padding: 28 }}>正在读取工作台成员…</div> : null}
          {!workbenchMembers.isPending && !scopedRows.length && !workbenchMembers.isError ? <div className="empty" style={{ padding: 28 }}>这个工作台还没有成员。</div> : null}
          {scopedRows.map(member => (
            <div className="members-row scoped" key={member.id}>
              <span className="member-name"><i>{member.name.slice(0, 1)}</i><b>{member.name}</b></span>
              <span className="member-account">{member.username}</span>
              <span><em className="member-label workbench">{member.role}</em></span>
              <span className="member-account">{new Date(member.addedAt).toLocaleDateString('zh-CN')}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="members-table">
          <div className="members-row global head"><span>成员</span><span>账号</span><span>所属团队</span><span>所属工作台</span></div>
          {members.isPending ? <div className="empty" style={{ padding: 28 }}>正在读取成员…</div> : null}
          {!members.isPending && !globalRows.length && !data?.error ? <div className="empty" style={{ padding: 28 }}>组织里还没有可显示的成员。</div> : null}
          {globalRows.map(person => (
            <div className="members-row global" key={person.id}>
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
      )}
    </div>
  );
}
