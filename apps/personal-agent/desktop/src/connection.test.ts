import { describe, expect, it, vi } from 'vitest';
import { Connection, type Pairing } from './connection';
import { defaults, type Settings } from './settings';

function fixture(initial: Partial<Settings> = {}) {
  const settings = { ...defaults, serverUrl: 'https://pa.example', ...initial };
  let owner: string | null = 'alice';
  let processState = { state: 'idle', pid: null as number | null };
  const daemon = {
    connect: vi.fn(async () => { processState = { state: 'connecting', pid: 123 }; }),
    shutdown: vi.fn(async () => { processState = { state: 'disconnected', pid: null }; }),
    getStatus: () => processState,
  };
  const pairing = vi.fn(async (): Promise<Pairing> => ({ userId: owner!, baUrl: 'https://ba.example', daemonKey: 'secret' }));
  const profile = vi.fn(async () => owner);
  const save = vi.fn();
  const connection = new Connection(settings, daemon, profile, pairing, save);
  return { settings, daemon, pairing, profile, save, connection, owner: (value: string | null) => { owner = value; } };
}

describe('desktop local connection lifecycle', () => {
  it('automatically pairs the logged-in owner by default and never returns the key in status', async () => {
    const f = fixture();
    await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
    expect(f.connection.status().loggedIn).toBe(true);
    expect(f.connection.status().autoConnect).toBe(true);
    await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
    expect(f.daemon.connect).toHaveBeenCalledWith('https://ba.example', { userId: 'alice', daemonKey: 'secret' });
    expect(f.settings).toMatchObject({ pairedUserId: 'alice', paused: false });
    expect(JSON.stringify(f.connection.status())).not.toContain('secret');
  });
  it('preserves pause after a client restart and refresh, and resumes explicitly', async () => {
    const f = fixture(); await f.connection.pair(); await f.connection.pause();
    const restarted = fixture(JSON.parse(JSON.stringify(f.settings)));
    await restarted.connection.refresh();
    expect(restarted.daemon.connect).not.toHaveBeenCalled();
    expect(restarted.connection.status().state).toBe('paused');
    await restarted.connection.pair();
    expect(restarted.daemon.connect).toHaveBeenCalledTimes(1);
  });
  it('restores only the paired logged-in identity on startup', async () => {
    const f = fixture({ pairedUserId: 'alice', paused: false });
    await f.connection.refresh(); await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
    f.owner('bob'); await f.connection.refresh();
    expect(f.daemon.shutdown).toHaveBeenCalled();
    expect(f.settings.pairedUserId).toBeNull();
    await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
  });
  it('disconnects on logout or inability to verify identity', async () => {
    const f = fixture(); await f.connection.pair();
    f.profile.mockRejectedValueOnce(new Error('offline'));
    await expect(f.connection.refresh()).rejects.toThrow('无法确认登录状态');
    expect(f.daemon.getStatus().pid).toBeNull();
    f.owner(null); await f.connection.refresh();
    expect(f.connection.status().loggedIn).toBe(false);
    expect(f.settings.pairedUserId).toBeNull();
  });
  it('stops and clears pairing when changing service', async () => {
    const f = fixture(); await f.connection.pair();
    await f.connection.changeServer('https://other.example');
    expect(f.settings).toMatchObject({ serverUrl: 'https://other.example', paused: false, pairedUserId: null });
    expect(f.daemon.getStatus().pid).toBeNull();
  });
  it('stops the old connection when pairing cannot verify login, and permits a later retry', async () => {
    const f = fixture(); await f.connection.pair();
    f.profile.mockRejectedValueOnce(new Error('offline'));
    await expect(f.connection.pair()).rejects.toThrow('无法确认登录状态');
    expect(f.daemon.getStatus().pid).toBeNull();
    expect(f.connection.status().loggedIn).toBe(false);
    expect(f.settings.pairedUserId).toBe('alice');
    await f.connection.pair();
    expect(f.daemon.getStatus().pid).toBe(123);
  });
  it('clears expired pairing immediately when the user retries after logout', async () => {
    const f = fixture(); await f.connection.pair();
    f.owner(null);
    await expect(f.connection.pair()).rejects.toThrow('请先');
    expect(f.daemon.getStatus().pid).toBeNull();
    expect(f.settings.pairedUserId).toBeNull();
    expect(f.pairing).toHaveBeenCalledTimes(1);
  });
  it('rejects a pairing reply for a changed identity', async () => {
    const f = fixture({ pairedUserId: 'alice', paused: false });
    f.pairing.mockResolvedValue({ userId: 'bob', baUrl: 'https://ba.example', daemonKey: 'wrong-key' });
    await expect(f.connection.refresh()).rejects.toThrow('账号已变化');
    expect(f.daemon.connect).not.toHaveBeenCalled();
    expect(f.settings.pairedUserId).toBeNull();
  });
  it('persists disabling automatic connection and explicitly enabling it reconnects', async () => {
    const f = fixture(); await f.connection.refresh();
    await f.connection.setAutoConnect(false);
    expect(f.daemon.getStatus().pid).toBeNull();
    const restarted = fixture(JSON.parse(JSON.stringify(f.settings)));
    await restarted.connection.refresh();
    expect(restarted.daemon.connect).not.toHaveBeenCalled();
    await restarted.connection.setAutoConnect(true);
    expect(restarted.daemon.connect).toHaveBeenCalledTimes(1);
    expect(restarted.settings).toMatchObject({ autoConnect: true, paused: false });
  });
  it('waits for login and does not automatically reconnect after unpairing', async () => {
    const f = fixture(); f.owner(null);
    await f.connection.refresh();
    expect(f.daemon.connect).not.toHaveBeenCalled();
    f.owner('alice'); await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
    await f.connection.forget(); await f.connection.refresh();
    expect(f.daemon.connect).toHaveBeenCalledTimes(1);
  });
});
