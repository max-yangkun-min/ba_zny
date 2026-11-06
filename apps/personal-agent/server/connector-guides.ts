import type { Store } from './store.js';

export const FEISHU = 'connector.builtin.feishu';
export interface ConnectorGuide {
  owner: string; name: string; available: number; pending_id: string | null; command_id: string | null; revision: number;
}
export function connectorGuide(store: Store, owner: string) {
  return store.get<ConnectorGuide>('SELECT * FROM connector_guides WHERE owner=? AND name=?', owner, FEISHU);
}
function queue(store: Store, owner: string, name: string) {
  const command = store.ledger.source.exit(() => store.command(owner, store.main(owner).id, 'instruction', { title: '飞书连接设置', content: '有待处理的连接后设置。请按当前方案中的连接引导处理；用户当前要求优先。', connectorGuide: name }));
  store.run('UPDATE connector_guides SET pending_id=?,command_id=?,revision=revision+1 WHERE owner=? AND name=?', command, command, owner, name);
  store.event(owner, 'rules');
}
// First observation is a baseline: existing connected users must not be interrupted.
// Connection transitions and the durable input share one transaction, not a new delivery mechanism.
export function observeConnector(store: Store, owner: string, name: string, connected: boolean) {
  if (name !== FEISHU) return;
  store.transaction(() => {
    const previous = connectorGuide(store, owner);
    if (previous && Boolean(previous.available) === connected) return;
    store.run(`INSERT INTO connector_guides(owner,name,available) VALUES(?,?,?) ON CONFLICT(owner,name)
      DO UPDATE SET available=excluded.available,revision=revision+(available!=excluded.available)`, owner, name, Number(connected));
    if (previous && !previous.available && connected && !previous.pending_id) queue(store, owner, name);
    if (previous && !!previous.available !== connected) store.event(owner, 'rules');
  });
}
export function restartConnectorGuide(store: Store, owner: string, name: string) {
  if (name !== FEISHU) throw new Error('此连接器暂未提供引导');
  return store.transaction(() => {
    const current = connectorGuide(store, owner);
    if (!current?.available) throw new Error('请先连接飞书，再重新设置');
    // Reuse an in-flight guide; an explicit restart after a terminal run gets a new reliable input.
    // Answers and question lifecycle remain in the existing ledger.
    const delivery = store.get<{status:string}>('SELECT status FROM commands WHERE id=?', current.command_id);
    const run = current.command_id ? store.ledger.run(current.command_id) : undefined;
    const finished = run && ['completed','failed','interrupted'].includes(run.status);
    if (!current.pending_id || !delivery || finished || ['failed','cancelled'].includes(delivery.status)) queue(store, owner, name);
    return connectorGuide(store, owner)!;
  });
}
export function finishConnectorGuide(store: Store, owner: string, pendingId: string) {
  const current = connectorGuide(store, owner);
  if (current?.pending_id !== pendingId) throw new Error('本次引导已变化，请查看当前引导');
  // Resolving from a user turn can precede the unused background wakeup.
  store.run("UPDATE activity_runs SET status='interrupted',reported=1 WHERE command_id=? AND command_id IN (SELECT id FROM commands WHERE status='pending' AND json_type(payload,'$.prepared') IS NULL)", current.command_id);
  store.run("UPDATE commands SET status='cancelled' WHERE id=? AND status='pending' AND json_type(payload,'$.prepared') IS NULL", current.command_id);
  store.run('UPDATE connector_guides SET pending_id=NULL,command_id=NULL,revision=revision+1 WHERE owner=? AND name=?', owner, FEISHU);
  store.event(owner, 'rules');
}
