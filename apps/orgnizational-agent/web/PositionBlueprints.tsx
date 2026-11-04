import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

interface MemberTag { memberId: string; tags: string[] }
interface PositionBlueprint {
  id: string;
  name: string;
  department: string;
  description: string;
  responsibilities: string[];
  tags: string[];
  memberTags: MemberTag[];
  version: number;
  updatedAt: string;
}

interface Draft {
  id: string | null;
  name: string;
  department: string;
  description: string;
  responsibilities: string;
  tags: string;
  memberTags: Record<string, string>;
}

const splitLines = (value: string) => value.split('\n').map(item => item.trim()).filter(Boolean);
const splitTags = (value: string) => value.split(/[,，]/).map(item => item.trim()).filter(Boolean);

function emptyDraft(): Draft {
  return { id: null, name: '', department: '', description: '', responsibilities: '', tags: '', memberTags: {} };
}

export function PositionBlueprints({ admin }: { admin: boolean }) {
  const queryClient = useQueryClient();
  const positions = useQuery({ queryKey: ['positions'], queryFn: () => api.position.list.query() });
  const organization = useQuery({ queryKey: ['positions', 'organization'], queryFn: () => api.position.organization.query() });
  const org = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [memberSearch, setMemberSearch] = useState('');
  const [error, setError] = useState('');
  const rows = (positions.data ?? []) as PositionBlueprint[];
  const people = useMemo(() => org.data?.people ?? [], [org.data]);

  const save = useMutation({
    mutationFn: (input: Draft) => {
      const payload = {
        name: input.name.trim(),
        department: input.department.trim(),
        description: input.description.trim(),
        responsibilities: splitLines(input.responsibilities),
        tags: splitTags(input.tags),
        memberTags: Object.entries(input.memberTags).map(([memberId, tags]) => ({ memberId, tags: splitTags(tags) })),
      };
      return input.id ? api.position.update.mutate({ id: input.id, ...payload }) : api.position.create.mutate(payload);
    },
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['positions'] }); setOpen(false); setError(''); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '保存失败'),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.position.remove.mutate({ id }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['positions'] }); setOpen(false); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '删除失败'),
  });

  const openCreate = () => { setDraft(emptyDraft()); setMemberSearch(''); setError(''); setOpen(true); };
  const openEdit = (position: PositionBlueprint) => {
    setDraft({
      id: position.id,
      name: position.name,
      department: position.department,
      description: position.description,
      responsibilities: position.responsibilities.join('\n'),
      tags: position.tags.join(', '),
      memberTags: Object.fromEntries(position.memberTags.map(item => [item.memberId, item.tags.join(', ')])),
    });
    setMemberSearch('');
    setError('');
    setOpen(true);
  };
  const toggleMember = (id: string) => {
    setDraft(current => {
      const next = { ...current.memberTags };
      if (id in next) delete next[id]; else next[id] = '';
      return { ...current, memberTags: next };
    });
  };

  const uniqueMembers = new Set(rows.flatMap(item => item.memberTags.map(tag => tag.memberId))).size;
  const departments = new Set(rows.map(item => item.department).filter(Boolean)).size;
  const filteredPeople = people.filter(person => !memberSearch.trim() || `${person.displayName} ${person.username}`.toLowerCase().includes(memberSearch.trim().toLowerCase()));

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet"><h2>岗位蓝图 <span className="tag">{organization.data?.name ?? '当前组织'}</span></h2><p>只管理当前组织的岗位；定义职责、标签和成员二次标签，后续搭建工作台时可按描述匹配岗位确认人。</p></div>
          {admin ? <button className="btn pri" onClick={openCreate}>＋ 新建岗位蓝图</button> : null}
        </div>
        <div className="stats" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
          <div><div className="v num">{rows.length}</div><div className="k">个岗位蓝图</div></div>
          <div><div className="v num">{departments}</div><div className="k">个部门</div></div>
          <div><div className="v num">{uniqueMembers}</div><div className="k">位成员已打标</div></div>
        </div>
        <div className="bpgrid">
          {rows.map(position => (
            <div className="bp" key={position.id}>
              <div className="t"><span>{position.name}</span><span className="tag">v{position.version}</span></div>
              <div className="s">{position.department || '未填部门'}</div>
              <div className="pos-desc">{position.description || '暂无岗位描述'}</div>
              {position.tags.length ? <div className="pos-tags">{position.tags.map(tag => <span key={tag}>{tag}</span>)}</div> : null}
              <div className="pos-members">
                {position.memberTags.length ? position.memberTags.map(item => {
                  const person = people.find(entry => entry.id === item.memberId);
                  return <div key={item.memberId}><b>{person?.displayName ?? item.memberId}</b><span>{item.tags.join('、') || '未打标签'}</span></div>;
                }) : <span>还没有成员打标</span>}
              </div>
              {admin ? <button className="btn sm" style={{ marginTop: 10 }} onClick={() => openEdit(position)}>编辑</button> : null}
            </div>
          ))}
          {!positions.isPending && !rows.length ? <div className="empty" style={{ padding: 30 }}>还没有岗位蓝图。</div> : null}
        </div>
      </div>

      {open ? (
        <div className="modal-mask" onClick={() => setOpen(false)}>
          <div className="modal position-modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd"><div><h2>{draft.id ? '编辑岗位蓝图' : '新建岗位蓝图'}</h2><p>岗位描述和成员标签会用于后续按工作台描述匹配确认岗位。</p></div><button className="close" onClick={() => setOpen(false)}>×</button></div>
            <div className="cfg-form">
              <div className="cfg-row">
                <label>岗位名称<input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} placeholder="例如：华东销售" /></label>
                <label>部门<input value={draft.department} onChange={event => setDraft({ ...draft, department: event.target.value })} placeholder="例如：销售部" /></label>
              </div>
              <label>岗位描述<textarea value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} placeholder="这个岗位负责什么、边界是什么" /></label>
              <label>职责清单（一行一条）<textarea value={draft.responsibilities} onChange={event => setDraft({ ...draft, responsibilities: event.target.value })} placeholder="开发客户\n推进商机\n跟进回款" /></label>
              <label>岗位标签（逗号分隔）<input value={draft.tags} onChange={event => setDraft({ ...draft, tags: event.target.value })} placeholder="销售, 华东, 客户" /></label>

              <div className="pos-member-edit">
                <div className="pos-member-edit-hd"><b>成员二次打标</b><span>勾选成员，并给他在这个岗位下的额外标签</span></div>
                <input className="member-search" placeholder="搜索成员" value={memberSearch} onChange={event => setMemberSearch(event.target.value)} />
                <div className="pos-people">
                  {filteredPeople.map(person => {
                    const selected = person.id in draft.memberTags;
                    return (
                      <div className={`pos-person${selected ? ' on' : ''}`} key={person.id}>
                        <label><input type="checkbox" checked={selected} onChange={() => toggleMember(person.id)} /><span><b>{person.displayName}</b><em>{person.username}</em></span></label>
                        {selected ? <input value={draft.memberTags[person.id] ?? ''} onChange={event => setDraft({ ...draft, memberTags: { ...draft.memberTags, [person.id]: event.target.value } })} placeholder="标签，如：主确认人、备份、技术评审" /> : null}
                      </div>
                    );
                  })}
                </div>
              </div>
              {error ? <div className="login-error">{error}</div> : null}
            </div>
            <div className="modal-ft">
              <span>{draft.id ? '修改后版本 +1' : '创建后立即可编辑'}</span>
              <div>
                {draft.id ? <button className="btn danger" disabled={remove.isPending} onClick={() => { if (window.confirm('删除这个岗位蓝图？')) remove.mutate(draft.id!); }}>删除</button> : null}
                <button className="btn" onClick={() => setOpen(false)}>取消</button>
                <button className="btn pri" disabled={save.isPending || !draft.name.trim()} onClick={() => save.mutate(draft)}>{save.isPending ? '保存中…' : '保存'}</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
