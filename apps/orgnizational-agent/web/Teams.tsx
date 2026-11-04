import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

interface TeamSummary {
  id: string;
  name: string;
  note: string;
  orgId: string;
  ownerUserId: string;
  myRole: string;
  memberCount: number;
  createdAt: string;
}

interface TeamMember {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  teamRole: string;
  joinedAt: string | null;
}

const isAdminRole = (role: string) => role === 'owner' || role === 'admin';

export function Teams() {
  const queryClient = useQueryClient();
  const mine = useQuery({ queryKey: ['teams', 'mine'], queryFn: () => api.team.mine.query() });
  const organization = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  const teams = (mine.data?.teams ?? []) as TeamSummary[];
  const selected = teams.find(team => team.id === selectedId) ?? null;
  const members = useQuery({
    queryKey: ['teams', 'members', selectedId],
    queryFn: () => api.team.members.query({ teamId: selectedId! }),
    enabled: Boolean(selectedId),
  });
  const people = organization.data?.people ?? [];
  const memberIds = new Set((members.data?.members ?? []).map(member => member.id));
  const candidates = people.filter(person => !memberIds.has(person.id) && (!search.trim() || `${person.displayName} ${person.username}`.toLowerCase().includes(search.trim().toLowerCase())));

  const create = useMutation({
    mutationFn: () => api.team.create.mutate({ name: name.trim(), note: note.trim() }),
    onSuccess: team => {
      void queryClient.invalidateQueries({ queryKey: ['teams', 'mine'] });
      setSelectedId(team.id); setCreateOpen(false); setName(''); setNote(''); setError('');
    },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '创建团队失败'),
  });
  const addMember = useMutation({
    mutationFn: (userId: string) => api.team.addMember.mutate({ teamId: selectedId!, userId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['teams', 'members', selectedId] });
      void queryClient.invalidateQueries({ queryKey: ['teams', 'mine'] });
      setAddOpen(false); setSearch(''); setError('');
    },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '添加成员失败'),
  });
  const removeMember = useMutation({
    mutationFn: (userId: string) => api.team.removeMember.mutate({ teamId: selectedId!, userId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['teams', 'members', selectedId] });
      void queryClient.invalidateQueries({ queryKey: ['teams', 'mine'] });
    },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '移除成员失败'),
  });

  const adminTeams = teams.filter(team => isAdminRole(team.myRole)).length;
  const selectedAdmin = selected ? isAdminRole(selected.myRole) : false;
  const memberRows = (members.data?.members ?? []) as TeamMember[];

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet"><h2>我的团队 <span className="tag">OAuth Team</span></h2><p>显示你所在的全部团队；你是管理员或负责人的团队会标出来。团队与 Blade 组织成员同步。</p></div>
          <button className="btn pri" onClick={() => { setCreateOpen(true); setError(''); }}>＋ 创建团队</button>
        </div>

        <div className="stats" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
          <div><div className="v num">{teams.length}</div><div className="k">个我所在的团队</div></div>
          <div><div className="v num">{adminTeams}</div><div className="k">个我管理的团队</div></div>
          <div><div className="v num">{teams.reduce((sum, team) => sum + team.memberCount, 0)}</div><div className="k">人次的团队关系</div></div>
        </div>

        {mine.isError ? <div className="login-error">{mine.error instanceof Error ? mine.error.message : '读取团队失败'}</div> : null}
        {error ? <div className="login-error">{error}</div> : null}

        <div className="team-grid">
          {teams.map(team => (
            <button className={`team-card${selectedId === team.id ? ' on' : ''}`} key={team.id} onClick={() => setSelectedId(team.id)}>
              <div className="team-card-hd"><b>{team.name}</b><span className={`team-role${isAdminRole(team.myRole) ? ' admin' : ''}`}>{isAdminRole(team.myRole) ? '管理员' : '成员'}</span></div>
              <div className="team-meta">{team.orgId || '当前组织'} · {team.memberCount} 人</div>
              <p>{team.note || '暂无团队说明'}</p>
            </button>
          ))}
          {!mine.isPending && !teams.length ? <div className="empty" style={{ padding: 30 }}>你还没有加入任何团队。</div> : null}
        </div>

        {selected ? (
          <div className="team-panel">
            <div className="team-panel-hd">
              <div><h3>{selected.name}</h3><p>{selected.note || `${selected.memberCount} 位成员`}</p></div>
              {selectedAdmin ? <button className="btn pri sm" onClick={() => { setAddOpen(true); setSearch(''); setError(''); }}>＋ 添加成员</button> : <span className="tag">只读 · 团队管理员可添加成员</span>}
            </div>
            {members.isPending ? <div className="empty" style={{ padding: 20 }}>正在读取成员…</div> : null}
            {members.isError ? <div className="login-error">{members.error instanceof Error ? members.error.message : '读取成员失败'}</div> : null}
            <div className="team-members">
              {memberRows.map(member => (
                <div className="team-member" key={member.id}>
                  <div className="team-avatar">{(member.displayName || member.username).slice(0, 1)}</div>
                  <div className="team-member-main"><b>{member.displayName || member.username}</b><span>{member.username}{isAdminRole(member.teamRole) ? ' · 管理员' : ''}</span></div>
                  {selectedAdmin && member.teamRole !== 'owner' ? <button className="btn sm" disabled={removeMember.isPending} onClick={() => removeMember.mutate(member.id)}>移除</button> : null}
                </div>
              ))}
              {!members.isPending && !memberRows.length ? <div className="empty" style={{ padding: 20 }}>团队还没有成员。</div> : null}
            </div>
          </div>
        ) : null}
      </div>

      {createOpen ? (
        <div className="modal-mask" onClick={() => setCreateOpen(false)}>
          <div className="modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd"><div><h2>创建团队</h2><p>创建后你自动成为团队负责人，可以拉组织成员进组。</p></div><button className="close" onClick={() => setCreateOpen(false)}>×</button></div>
            <div className="start-hook-body">
              <div className="team-form">
                <label className="team-form-row"><span>团队名称</span><input className="rt-form-input" autoFocus value={name} onChange={event => setName(event.target.value)} placeholder="例如：华东对账组" /></label>
                <label className="team-form-row"><span>团队说明</span><textarea className="rt-form-textarea" value={note} onChange={event => setNote(event.target.value)} placeholder="这个团队负责什么（可选）" /></label>
              </div>
              {error ? <div className="login-error">{error}</div> : null}
            </div>
            <div className="modal-ft"><span>团队会出现在 OAuth 团队列表里</span><div><button className="btn" onClick={() => setCreateOpen(false)}>取消</button><button className="btn pri" disabled={!name.trim() || create.isPending} onClick={() => create.mutate()}>{create.isPending ? '创建中…' : '创建'}</button></div></div>
          </div>
        </div>
      ) : null}

      {addOpen && selected ? (
        <div className="modal-mask" onClick={() => setAddOpen(false)}>
          <div className="modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd"><div><h2>添加成员到「{selected.name}」</h2><p>成员来自当前 Blade 组织；添加后会立即出现在团队里。</p></div><button className="close" onClick={() => setAddOpen(false)}>×</button></div>
            <div className="start-hook-body">
              <input className="rt-form-input" autoFocus value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索成员姓名或账号" />
              <div className="team-candidates">
                {candidates.map(person => (
                  <div className="team-candidate" key={person.id}>
                    <div><b>{person.displayName}</b><span>{person.username}</span></div>
                    <button className="btn sm" disabled={addMember.isPending} onClick={() => addMember.mutate(person.id)}>添加</button>
                  </div>
                ))}
                {!candidates.length ? <div className="empty" style={{ padding: 16 }}>没有可添加的组织成员。</div> : null}
              </div>
              {error ? <div className="login-error">{error}</div> : null}
            </div>
            <div className="modal-ft"><span>只显示还没加入这个团队的成员</span><div><button className="btn" onClick={() => setAddOpen(false)}>关闭</button></div></div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
