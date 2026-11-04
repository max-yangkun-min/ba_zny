import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export function SkillDetailModal({ id, onClose }: { id: string; onClose: () => void }) {
  const skill = useQuery({ queryKey: ['skill', id], queryFn: () => api.skills.get.query({ id }) });
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal skill-detail-modal" onClick={event => event.stopPropagation()}>
        <div className="modal-hd">
          <div><h2>{skill.data?.name ?? '技能详情'}</h2><p>{id}</p></div>
          <button className="close" onClick={onClose}>×</button>
        </div>
        {skill.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取技能…</div> : null}
        {skill.isError ? <div className="login-error" style={{ margin: '0 20px' }}>{skill.error instanceof Error ? skill.error.message : '读取技能失败'}</div> : null}
        {skill.data ? (
          <div className="skill-detail-body">
            <p>{skill.data.description || '这个技能还没有说明。'}</p>
            <div className="skill-detail-meta">
              <span>来源：{skill.data.source}</span>
              <span>{skill.data.installed ? '已安装' : '未安装'}</span>
              {skill.data.hasTools ? <span>带工具</span> : null}
              {skill.data.org ? <span>{skill.data.org}</span> : null}
            </div>
          </div>
        ) : null}
        <div className="modal-ft"><span>技能 id 可直接用于工作台配置</span><div>{skill.data?.hubUrl ? <a className="btn" href={skill.data.hubUrl} target="_blank" rel="noreferrer">在 Hub 查看</a> : null}<button className="btn" onClick={onClose}>关闭</button></div></div>
      </div>
    </div>
  );
}
