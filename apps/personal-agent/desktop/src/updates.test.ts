import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Updates } from './updates';

async function fixture(release: unknown = { version: '0.2.0', url: 'https://dl.bladeai.com.cn/Personal-Agent-0.2.0-x64-Setup.exe' }) {
  const directory = await mkdtemp(join(tmpdir(), 'personal-agent-updates-'));
  const fetcher = vi.fn(async (url: string) => url.endsWith('/api/latest')
    ? new Response(JSON.stringify({ product: 'pa', platform: 'windows-x64', sha256: createHash('sha256').update('installer-bytes').digest('hex'), size: 15, ...(release as object) }), { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response('installer-bytes', { status: 200, headers: { 'content-length': '15' } }));
  const service = new Updates('0.1.0', { product: 'pa', endpoint: 'https://dl.bladeai.com.cn/api/latest', downloadDir: directory, fetcher });
  return { service, fetcher, directory };
}

describe('desktop update lifecycle', () => {
  it('reuses a verified installer after postponing and restarting instead of downloading again', async () => {
    const f = await fixture();
    try {
      await f.service.check(); f.fetcher.mockClear();
      const onReady = vi.fn();
      const restarted = new Updates('0.1.0', { product: 'pa', endpoint: 'https://dl.bladeai.com.cn/api/latest', downloadDir: f.directory, fetcher: f.fetcher, onReady });
      await restarted.check();
      expect(f.fetcher).toHaveBeenCalledTimes(1);
      expect(restarted.status()).toMatchObject({ state: 'ready', nextVersion: '0.2.0' });
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(await readFile(restarted.install(), 'utf8')).toBe('installer-bytes');
      restarted.stop();
      expect(() => restarted.install()).toThrow();
      expect(await readFile(f.service.install(), 'utf8')).toBe('installer-bytes');
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });

  it('downloads again if a cached installer has the right size but the wrong hash', async () => {
    const f = await fixture();
    try {
      await f.service.check(); await writeFile(f.service.install(), Buffer.alloc(15, 'x')); f.fetcher.mockClear();
      const restarted = new Updates('0.1.0', { product: 'pa', endpoint: 'https://dl.bladeai.com.cn/api/latest', downloadDir: f.directory, fetcher: f.fetcher });
      await restarted.check();
      expect(f.fetcher).toHaveBeenCalledTimes(2);
      expect(await readFile(restarted.install(), 'utf8')).toBe('installer-bytes');
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });
  it('checks the central release API, downloads a newer installer and exposes it for install', async () => {
    const f = await fixture();
    await f.service.check();
    expect(f.fetcher).toHaveBeenCalledWith('https://dl.bladeai.com.cn/api/latest', expect.anything());
    expect(f.service.status()).toMatchObject({ state: 'ready', version: '0.1.0', nextVersion: '0.2.0' });
    expect(await readFile(f.service.install(), 'utf8')).toBe('installer-bytes');
    await rm(f.directory, { recursive: true, force: true });
  });

  it('does not download when the central API reports the current version', async () => {
    const f = await fixture({ version: '0.1.0', url: 'https://dl.bladeai.com.cn/current.exe' });
    await f.service.check();
    expect(f.service.status().state).toBe('current');
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    await rm(f.directory, { recursive: true, force: true });
  });

  it('orders numeric prerelease identifiers semantically', async () => {
    const f = await fixture({ version: '0.1.0-beta.10', url: 'https://dl.bladeai.com.cn/Personal-Agent-0.1.0-beta.10-x64-Setup.exe' });
    const current = new Updates('0.1.0-beta.2', { product: 'pa', endpoint: 'https://dl.bladeai.com.cn/api/latest', downloadDir: f.directory, fetcher: f.fetcher });
    await current.check();
    expect(current.status()).toMatchObject({ state: 'ready', nextVersion: '0.1.0-beta.10' });
    await rm(f.directory, { recursive: true, force: true });
  });

  it('suppresses background checks when disabled but permits a manual check', async () => {
    const f = await fixture(); f.service.configure(false);
    await f.service.check();
    expect(f.fetcher).not.toHaveBeenCalled();
    await f.service.check(true);
    expect(f.service.status().state).toBe('ready');
    await rm(f.directory, { recursive: true, force: true });
  });

  it('rejects malformed or insecure release metadata without leaking response details', async () => {
    const f = await fixture({ version: '0.2.0', url: 'http://malicious.example/update.exe' });
    await f.service.check();
    expect(f.service.status().state).toBe('error');
    expect(JSON.stringify(f.service.status())).not.toContain('malicious');
    await rm(f.directory, { recursive: true, force: true });
  });

  it('rejects installer responses redirected to a non-HTTPS URL', async () => {
    const f = await fixture();
    f.fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/latest')) return new Response(JSON.stringify({ product: 'pa', platform: 'windows-x64', size: 15, sha256: createHash('sha256').update('installer-bytes').digest('hex'), version: '0.2.0', url: 'https://dl.bladeai.com.cn/Personal-Agent-0.2.0-x64-Setup.exe' }), { status: 200 });
      expect(init?.redirect).toBe('error');
      const response = new Response('installer-bytes', { status: 200 });
      Object.defineProperty(response, 'url', { value: 'http://mirror.example/update.exe' });
      return response;
    });
    await f.service.check();
    expect(f.service.status().state).toBe('error');
    expect(f.service.status().detail).toContain('重定向到不安全地址');
    await rm(f.directory, { recursive: true, force: true });
  });
  it.each([
    { product: 'ba' }, { platform: 'android' }, { sha256: '0'.repeat(64) }, { size: 16 },
  ])('refuses a wrong product/platform or corrupt installer: %j', async metadata => {
    const f = await fixture({ version: '0.2.0', url: 'https://dl.bladeai.com.cn/update.exe', ...metadata });
    await f.service.check();
    expect(f.service.status().state).toBe('error');
    expect(() => f.service.install()).toThrow();
    await rm(f.directory, { recursive: true, force: true });
  });

  it('cancels an active response stream and removes the partial installer', async () => {
    const f = await fixture();
    let downloading!: () => void;
    const started = new Promise<void>(resolve => { downloading = resolve; });
    f.fetcher.mockImplementation(async url => {
      if (url.endsWith('/api/latest')) return new Response(JSON.stringify({ product: 'pa', platform: 'windows-x64', version: '0.2.0', url: 'https://dl.bladeai.com.cn/update.exe', size: 15, sha256: '0'.repeat(64) }));
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('MZ')); downloading(); } }));
    });
    const checking = f.service.check();
    await started;
    f.service.configure(false);
    await checking;
    expect(f.service.status().state).toBe('idle');
    expect(() => f.service.install()).toThrow();
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(f.directory)).toEqual([]);
    await rm(f.directory, { recursive: true, force: true });
  });

});
