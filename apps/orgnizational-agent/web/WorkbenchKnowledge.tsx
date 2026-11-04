import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint, KnowledgeRef } from '../shared/blueprint';
import { api } from './api';
import { KnowledgeDetailModal } from './KnowledgeDetail';

interface BaKnowledge {
  id: string;
  name: string;
  description: string;
  documents: number;
  ready: number;
  visibility: string;
  owner: string | null;
  installed: boolean;
  engine: string;
}

const toRef = (item: BaKnowledge): KnowledgeRef => ({ id: item.id, name: item.name, description: item.description, documents: item.documents });

export function WorkbenchKnowledge({ blueprint }: { blueprint: Blueprint }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<KnowledgeRef[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<{ id: string; name: string } | null>(null);
  const items = blueprint.capability.knowledge ?? [];
  const library = useQuery({ queryKey: ['knowledge', 'ba'], queryFn: () => api.knowledge.list.query({}), enabled: open });

  const save = useMutation({
    mutationFn: (next: KnowledgeRef[]) => api.workbench.updateConfig.mutate({ id: blueprint.id, knowledge: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['blueprint', blueprint.id] });
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      setOpen(false);
      setError('');
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '保存失败'),
  });

  const openPicker = () => { setSelected(items); setSearch(''); setError(''); setOpen(true); };
  const toggle = (item: BaKnowledge) => {
    setSelected(current => current.some(entry => entry.id === item.id) ? current.filter(entry => entry.id !== item.id) : [...current, toRef(item)]);
  };
  const rows = ((library.data?.knowledgeBases ?? []) as BaKnowledge[]).filter(item => {
    const keyword = search.trim().toLowerCase();
    return !keyword || `${item.name} ${item.description} ${item.owner ?? ''}`.toLowerCase().includes(keyword);
  });

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet">
            <h2>知识与资料</h2>
            <p>「{blueprint.name}」连接 BA 知识库；成员在这个工作台里查资料时只会看到这些。</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><span className="tag">{items.length} 个</span><button className="btn pri sm" onClick={openPicker}>＋ 连接知识库</button></div>
        </div>
        {!items.length ? <div className="empty" style={{ padding: 30 }}>这份工作台还没有连接知识库。点右上角从 BA 知识库里选择。</div> : null}
        <div className="sk">
          {items.map(item => (
            <div className="bp" key={item.id}>
              <div className="t"><button className="skill-open" onClick={() => setDetail({ id: item.id, name: item.name })}>{item.name}</button><span className="tag">{item.documents ? `${item.documents} 份` : '知识库'}</span></div>
              <div className="s">{item.description || '暂无说明'}</div>
              <div className="kv" style={{ justifyContent: 'space-between' }}>
                <span>BA 知识库 #{item.id}</span>
                <span className="rule-actions"><button className="btn sm" onClick={() => setDetail({ id: item.id, name: item.name })}>查看</button><button className="btn sm" disabled={save.isPending} onClick={() => save.mutate(items.filter(entry => entry.id !== item.id))}>移除</button></span>
              </div>
            </div>
          ))}
        </div>

        {detail ? <KnowledgeDetailModal id={detail.id} fallbackName={detail.name} onClose={() => setDetail(null)} /> : null}

        {open ? (
          <div className="modal-mask" onClick={() => setOpen(false)}>
            <div className="modal" onClick={event => event.stopPropagation()}>
              <div className="modal-hd"><div><h2>连接知识库</h2><p>从 BA 当前账号可见的知识库里选择；连接关系只写入当前工作台。</p></div><button className="close" onClick={() => setOpen(false)}>×</button></div>
              <div className="publish-tools"><input className="member-search" autoFocus placeholder="搜索知识库" value={search} onChange={event => setSearch(event.target.value)} /><span className="publish-count">已选 {selected.length}</span></div>
              {library.isError ? <div className="login-error" style={{ margin: '0 20px 10px' }}>{library.error instanceof Error ? library.error.message : '读取 BA 知识库失败'}</div> : null}
              <div className="publish-list">
                {library.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取 BA 知识库…</div> : null}
                {rows.map(item => (
                  <label className={`publish-person${selected.some(entry => entry.id === item.id) ? ' on' : ''}`} key={item.id}>
                    <input type="checkbox" checked={selected.some(entry => entry.id === item.id)} onChange={() => toggle(item)} />
                    <span className="skill-pick-name"><b>{item.name}</b><em>{item.description || `#${item.id}`} · {item.documents} 份文档</em></span>
                    <span className="publish-role">{item.owner ? `${item.owner}` : item.visibility}{item.installed ? ' · 已安装' : ''}</span>
                  </label>
                ))}
                {!library.isPending && !rows.length ? <div className="empty" style={{ padding: 24 }}>BA 里还没有可见的知识库。</div> : null}
              </div>
              {error ? <div className="login-error" style={{ margin: '0 20px' }}>{error}</div> : null}
              <div className="modal-ft"><span>已选 {selected.length} 个知识库</span><div><button className="btn" onClick={() => setOpen(false)}>取消</button><button className="btn pri" disabled={save.isPending} onClick={() => save.mutate(selected)}>{save.isPending ? '保存中…' : '保存'}</button></div></div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
