import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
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
  engine: string;
}

export function GlobalKnowledge() {
  const [search, setSearch] = useState('');
  const [detail, setDetail] = useState<{ id: string; name: string } | null>(null);
  const library = useQuery({ queryKey: ['knowledge', 'ba'], queryFn: () => api.knowledge.list.query({}) });
  const items = (library.data?.knowledgeBases ?? []) as BaKnowledge[];
  const rows = items.filter(item => {
    const keyword = search.trim().toLowerCase();
    return !keyword || `${item.name} ${item.description} ${item.owner ?? ''}`.toLowerCase().includes(keyword);
  });
  return (
    <div className="spane on">
      <div className="page">
        <div className="conn-top">
          <div><h2>知识与资料</h2><p className="conn-subtitle">来自 BA 当前账号可见的知识库；连接哪个知识库到工作台，在具体工作台里设置。</p></div>
          <div className="conn-top-actions"><span>{items.length} 个知识库</span><button className="btn sm" disabled={library.isFetching} onClick={() => void library.refetch()}>{library.isFetching ? '刷新中…' : '刷新 BA 知识库'}</button></div>
        </div>
        <div className="publish-tools" style={{ margin: '12px 0' }}><input className="member-search" placeholder="搜索知识库" value={search} onChange={event => setSearch(event.target.value)} /></div>
        {library.isError ? <div className="login-error">{library.error instanceof Error ? library.error.message : '读取 BA 知识库失败'}</div> : null}
        <div className="sk">
          {library.isPending ? <div className="empty" style={{ padding: 26 }}>正在读取 BA 知识库…</div> : null}
          {rows.map(item => (
            <div className="bp" key={item.id}>
              <div className="t"><button className="skill-open" onClick={() => setDetail({ id: item.id, name: item.name })}>{item.name}</button><span className="tag">{item.documents} 份</span></div>
              <div className="s">{item.description || '暂无说明'}</div>
              <div className="kv" style={{ justifyContent: 'space-between' }}><span>BA 知识库 #{item.id}</span><span>{item.owner ? `owner ${item.owner}` : item.visibility}</span></div>
            </div>
          ))}
          {!library.isPending && !rows.length && !library.isError ? <div className="empty" style={{ padding: 26 }}>BA 里还没有可见的知识库。</div> : null}
        </div>
        {detail ? <KnowledgeDetailModal id={detail.id} fallbackName={detail.name} onClose={() => setDetail(null)} /> : null}
      </div>
    </div>
  );
}
