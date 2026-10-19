import type { Engine } from './engine.js';
import { id, type Store } from './store.js';
import type { Connector } from './connectors.js';

export function reconcileBrowserSessions(store: Store, owner: string, connectors: Connector[]) {
  const connected = new Set(connectors.filter(c => c.connection.status === 'connected').map(c => c.name));
  store.transaction(() => {
    for (const row of store.all<{ name: string; ba_id: string }>('SELECT name,ba_id FROM connector_browser_sessions WHERE owner=?', owner)) {
      if (connected.has(row.name)) continue;
      queueBrowserCleanup(store, owner, row.name, row.ba_id);
      store.run('DELETE FROM connector_browser_sessions WHERE owner=? AND name=?', owner, row.name);
    }
  });
}

export function queueBrowserCleanup(store: Store, owner: string, name: string, baId: string) {
  store.run('INSERT INTO connector_authorizations(id,owner,name,ba_id,expires) VALUES(?,?,?,?,0)', id(), owner, name, baId);
}

export async function cancelAuthorization(engine: Engine, owner: string, authorizationId: string) {
  const row = engine.store.get<{ ba_id: string }>('SELECT ba_id FROM connector_authorizations WHERE id=? AND owner=?', authorizationId, owner);
  if (!row) return;
  try { await engine.blade.client(owner).sessions.deleteSession(row.ba_id, { deleteWorkspace: true }); }
  catch (error) { if ((error as { status?: number })?.status !== 404) throw error; }
  engine.store.run('DELETE FROM connector_authorizations WHERE id=? AND owner=? AND ba_id=?', authorizationId, owner, row.ba_id);
}

export async function cleanupExpiredAuthorizations(engine: Engine) {
  const rows = engine.store.all<{ id: string; owner: string }>('SELECT id,owner FROM connector_authorizations WHERE expires<? ORDER BY expires LIMIT 20', Date.now());
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
    while (index < rows.length) { const row = rows[index++]; try { await cancelAuthorization(engine, row.owner, row.id); } catch { /* Keep cleanup pending for retry; never expose BA errors or credentials. */ } }
  }));
}
