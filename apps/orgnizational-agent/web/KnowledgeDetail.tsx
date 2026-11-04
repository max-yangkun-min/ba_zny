import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export function KnowledgeDetailModal({ id, fallbackName, onClose }: { id: string; fallbackName?: string; onClose: () => void }) {
  const knowledge = useQuery({ queryKey: ['knowledge', 'detail', id], queryFn: () => api.knowledge.get.query({ id }) });
  const hubUrl = knowledge.data?.hubUrl ?? null;
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal skill-detail-modal" onClick={event => event.stopPropagation()}>
        <div className="modal-hd">
          <div><h2>{knowledge.data?.name ?? fallbackName ?? '知识库详情'}</h2><p>BA 知识库 #{id}</p></div>
          <button className="close" onClick={onClose}>×</button>
        </div>
        {knowledge.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取知识库…</div> : null}
        {knowledge.isError ? <div className="login-error" style={{ margin: '0 20px' }}>{knowledge.error instanceof Error ? knowledge.error.message : '读取知识库失败'}</div> : null}
        {knowledge.data ? (
          <div className="skill-detail-body">
            <p>{knowledge.data.description || '这个知识库还没有说明。'}</p>
            <div className="skill-detail-meta">
              <span>{knowledge.data.documents} 份文档</span>
              <span>{knowledge.data.engine === 'local' ? '本机索引' : knowledge.data.engine}</span>
              <span>{knowledge.data.owner ? `owner ${knowledge.data.owner}` : knowledge.data.visibility}</span>
            </div>
          </div>
        ) : null}
        <div className="modal-ft">
          <span>知识库 id 可直接用于工作台配置</span>
          <div>
            {hubUrl ? <a className="btn" href={hubUrl} target="_blank" rel="noreferrer">在 Hub 查看</a> : null}
            <button className="btn" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    </div>
  );
}
