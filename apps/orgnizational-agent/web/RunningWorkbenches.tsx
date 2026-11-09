import { useQuery } from '@tanstack/react-query';
import { api } from './api';

const pendingLabel = (pending: { kind: string; actor?: string }) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor ?? '对方'}` : '助手在办';

/** 工坊运行看板：管理员查看所有工作台当前在办的事项。 */
export function RunningWorkbenches({ workbenchId }: { workbenchId?: string }) {
  const running = useQuery({ queryKey: ['workbench', 'running'], queryFn: () => api.workbench.running.query(), refetchInterval: 5000 });
  const org = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const items = (running.data ?? []).filter(item => !workbenchId || item.workbenchId === workbenchId);
  const names = Object.fromEntries((org.data?.people ?? []).map(person => [person.id, person.displayName]));
  const workbenches = new Set(items.map(item => item.workbenchId)).size;
  return (
    <div className="spane on">
      <div className="page running-page">
        <div className="running-hd">
          <div><h2>运行中的工作台</h2><p>{workbenchId ? '本工作台所有成员当前在办的事项，按最近更新排序。' : '所有工作台当前在办的事项，按最近更新排序。'}</p></div>
          <div className="running-stats"><span><b>{items.length}</b>个在办事项</span><span><b>{workbenches}</b>个工作台</span></div>
        </div>
        {running.isPending ? <div className="empty">正在读取运行事项…</div> : null}
        {running.isError ? <div className="login-error">{running.error instanceof Error ? running.error.message : '读取运行事项失败'}</div> : null}
        {!running.isPending && !items.length ? <div className="running-empty"><b>当前没有运行中的事项</b><span>新建任务或从外部 Webhook 发起后，会出现在这里。</span></div> : null}
        {items.length ? (
          <div className="running-table">
            <div className="running-row head"><span>工作台</span><span>事项</span><span>当前阶段</span><span>卡点</span><span>负责人</span><span>更新</span></div>
            {items.map(item => (
              <button className="running-row" key={item.id} onClick={() => { window.location.hash = `#/workbench/${item.workbenchId}`; }}>
                <span className="running-wb"><b>{item.workbenchName}</b><small>{item.workbenchPosition}</small></span>
                <span className="running-task"><b>{item.title}</b><small>{item.issueKey}</small></span>
                <span className="running-stage">{item.stageName}</span>
                <span><em className={`mod-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</em></span>
                <span>{item.assigneeId ? names[item.assigneeId] ?? item.assigneeId : '未分配'}</span>
                <span className="running-date">{new Date(item.updatedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
