import { useQuery } from '@tanstack/react-query';
import type { BlueprintSummary } from '../shared/summary';
import { api } from './api';

export function MyWorkbenches({ name, admin, onOpen, onStudio }: {
  name: string;
  admin: boolean;
  onOpen: (id: string) => void;
  onStudio: () => void;
}) {
  const mine = useQuery({ queryKey: ['workbench', 'mine'], queryFn: () => api.workbench.mine.query() });
  const items = (mine.data ?? []) as (BlueprintSummary & { role: string })[];
  const shared = useQuery({ queryKey: ['workbench', 'shared'], queryFn: () => api.workbench.shared.query() });
  const sharedItems = (shared.data ?? []) as BlueprintSummary[];

  const card = (item: BlueprintSummary & { role?: string }) => (
    <button className="home-card" key={item.id} onClick={() => onOpen(item.id)}>
      <div className="home-card-top">
        <span className="home-role">{item.role}</span>
        <span className="home-version">{item.visibility === 'private' ? '仅自己可见' : item.visibility === 'team' ? '团队可见' : item.draftChanges ? '草稿 · 待发布' : `v${item.version}`}</span>
      </div>
      <b>{item.name}</b>
      <span className="home-position">{item.position}</span>
      <p>{item.summary}</p>
      <div className="home-card-ft">
        <span>{item.members} 人</span>
        <span>{new Date(item.updatedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}</span>
        <em>进入 →</em>
      </div>
    </button>
  );

  return (
    <div className="home" id="scr-home">
      <div className="home-hd">
        <div>
          <div className="eyebrow">我的工作台</div>
          <h1>{name}，你好</h1>
          <p>这里是你被分配的工作台。进入具体工作台后，助手会按岗位流程推进事项。</p>
        </div>
        {admin ? <button className="btn" onClick={onStudio}>去工坊搭建</button> : null}
      </div>

      {mine.isPending ? <div className="home-empty">正在读取你的工作台…</div> : null}
      {mine.isError ? <div className="login-error">{mine.error instanceof Error ? mine.error.message : '读取工作台失败'}</div> : null}
      {!mine.isPending && !items.length ? (
        <div className="home-empty">
          <b>还没有发布给你的工作台</b>
          <span>{admin ? '去工坊创建一份，发布时选择成员。' : '等管理员发布后，它会出现在这里。'}</span>
        </div>
      ) : null}

      <div className="home-grid">
        {items.map(item => card(item))}
        {sharedItems.length ? <div className="home-shared-hd"><b>组织共享</b><span>其他同事公开的工作台，只能使用，不能编辑</span></div> : null}
        {sharedItems.map(item => card({ ...item, role: '组织可见' }))}
      </div>
    </div>
  );
}
