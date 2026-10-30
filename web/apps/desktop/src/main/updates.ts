import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';

export interface UpdateStatus {
  state: 'unavailable' | 'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'error';
  version: string;
  nextVersion?: string;
  percent?: number;
  detail?: string;
}

export interface LatestRelease {
  version: string;
  url: string;
  product: 'ba' | 'pa';
  platform: 'windows-x64';
  sha256: string;
  size: number;
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

interface UpdatesOptions {
  product: 'ba' | 'pa';
  endpoint?: string;
  downloadDir?: string;
  fetcher?: Fetcher;
  onReady?: (release: LatestRelease) => void;
}

const ORIGIN = 'https://dl.bladeai.com.cn';

async function cachedInstallerMatches(path: string, release: LatestRelease, signal: AbortSignal): Promise<boolean> {
  const hash = createHash('sha256');
  let received = 0;
  try {
    for await (const chunk of createReadStream(path, { signal })) {
      received += chunk.length;
      if (received > release.size) return false;
      hash.update(chunk);
    }
    return received === release.size && hash.digest('hex') === release.sha256;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

function versionParts(value: string) {
  const match = value.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''] as const;
}

function compareVersions(left: string, right: string) {
  const a = versionParts(left); const b = versionParts(right);
  if (!a || !b) throw new Error('更新服务返回了无效版本号');
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  const aIds = a[3] ? a[3].split('.') : [];
  const bIds = b[3] ? b[3].split('.') : [];
  if (!aIds.length && bIds.length) return 1;
  if (aIds.length && !bIds.length) return -1;
  for (let i = 0; i < Math.max(aIds.length, bIds.length); i += 1) {
    if (aIds[i] === undefined) return -1;
    if (bIds[i] === undefined) return 1;
    const aNumeric = /^\d+$/.test(aIds[i]); const bNumeric = /^\d+$/.test(bIds[i]);
    if (aNumeric && bNumeric) {
      const result = Number(aIds[i]) - Number(bIds[i]);
      if (result) return result > 0 ? 1 : -1;
    } else if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    else if (aIds[i] !== bIds[i]) return aIds[i] > bIds[i] ? 1 : -1;
  }
  return 0;
}

function releaseFrom(value: unknown): LatestRelease {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const { version, url, product, platform, sha256, size } = raw;
  if (typeof version !== 'string' || typeof url !== 'string' || (product !== 'ba' && product !== 'pa') || platform !== 'windows-x64'
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || Number(size) <= 0) {
    throw new Error('更新服务返回了不完整版本信息');
  }
  const parsed = new URL(url);
  if (parsed.origin !== ORIGIN || parsed.username || parsed.password) throw new Error('更新下载地址不安全');
  if (!versionParts(version)) throw new Error('更新服务返回了无效版本号');
  return { version: version.replace(/^v/i, ''), url: parsed.href, product, platform, sha256, size: Number(size) };
}

export class Updates {
  private source: string;
  private enabled = true;
  private pending?: Promise<void>;
  private cancellation?: AbortController;
  private downloaded?: string;
  private state: UpdateStatus;

  constructor(private version: string, private options: UpdatesOptions) {
    this.source = options.endpoint ?? `${ORIGIN}/api/${options.product}/windows-x64/latest.json`;
    this.state = { state: 'idle', version };
  }

  status() { return { ...this.state, enabled: this.enabled, available: Boolean(this.options.downloadDir) }; }

  configure(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) this.cancellation?.abort();
  }

  check(manual = false): Promise<void> {
    if ((!manual && !this.enabled) || this.state.state === 'ready') return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = this.runCheck(manual);
    return this.pending;
  }

  install() {
    if (!this.downloaded || this.state.state !== 'ready') throw new Error('请先检查并下载更新');
    return this.downloaded;
  }

  stop() {
    this.cancellation?.abort();
    this.downloaded = undefined;
  }

  private async runCheck(manual: boolean) {
    const fetcher = this.options.fetcher ?? fetch;
    const cancellation = new AbortController();
    this.cancellation = cancellation;
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(30 * 60 * 1000)]);
    let temporary: string | undefined;
    try {
      this.state = { state: 'checking', version: this.version };
      const response = await fetcher(this.source, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), redirect: 'error', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`更新服务响应 ${response.status}`);
      const release = releaseFrom(await response.json());
      if (release.product !== this.options.product) throw new Error('更新包不属于当前应用');
      if (compareVersions(release.version, this.version) <= 0) {
        this.state = { state: 'current', version: this.version };
        return;
      }
      signal.throwIfAborted();
      if (!manual && !this.enabled) return;
      if (!this.options.downloadDir) throw new Error('当前客户端未配置更新目录');
      await mkdir(this.options.downloadDir, { recursive: true });
      const name = basename(new URL(release.url).pathname) || `Personal-Agent-${release.version}-x64-Setup.exe`;
      if (!/\.exe$/i.test(name)) throw new Error('更新下载地址不是 Windows 安装包');
      const path = join(this.options.downloadDir, name);
      if (await cachedInstallerMatches(path, release, signal)) {
        signal.throwIfAborted();
        this.downloaded = path;
        this.state = { state: 'ready', version: this.version, nextVersion: release.version, percent: 100 };
        this.options.onReady?.(release);
        return;
      }
      const download = await fetcher(release.url, { signal, redirect: 'error' });
      if (download.url) {
        const finalUrl = new URL(download.url);
        if (finalUrl.protocol !== 'https:' || finalUrl.username || finalUrl.password) throw new Error('更新下载地址重定向到不安全地址');
      }
      if (!download.ok || !download.body) throw new Error(`更新下载失败（${download.status}）`);
      this.state = { state: 'downloading', version: this.version, nextVersion: release.version, percent: 0 };
      const total = release.size;
      const hash = createHash('sha256');
      temporary = `${path}.partial`;
      let received = 0;
      const progress = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          received += chunk.byteLength;
          if (received > total) { callback(new Error('更新包大小不匹配')); return; }
          hash.update(chunk);
          this.state = { ...this.state, state: 'downloading', percent: total ? Math.min(99, Math.round(received / total * 100)) : undefined };
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(download.body as Parameters<typeof Readable.fromWeb>[0]), progress, createWriteStream(temporary), { signal });
      signal.throwIfAborted();
      if (received !== total || hash.digest('hex') !== release.sha256) throw new Error('更新包校验失败，请重新下载');
      await rename(temporary, path);
      temporary = undefined;
      this.downloaded = path;
      this.state = { state: 'ready', version: this.version, nextVersion: release.version, percent: 100 };
      this.options.onReady?.(release);
    } catch (error) {
      if (cancellation.signal.aborted) {
        this.state = { state: 'idle', version: this.version };
      } else {
        this.state = { state: 'error', version: this.version, detail: error instanceof Error ? error.message : '暂时无法获取更新，请稍后重试。' };
      }
    } finally {
      if (temporary) await rm(temporary, { force: true });
      if (this.cancellation === cancellation) this.cancellation = undefined;
      this.pending = undefined;
    }
  }
}
