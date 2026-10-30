import { desktop } from './Desktop';

const prepared = new Set<string>();
const pending = new Map<string, Promise<unknown>>();

/** Match Blade's auth flow: once per server/account, silent and retryable. */
export function prepareExtensionAfterLogin(owner: string): Promise<unknown> {
  if (!desktop?.isWindows) return Promise.resolve();
  const key = `${window.location.origin}:${owner}`;
  if (prepared.has(key)) return Promise.resolve();
  const existing = pending.get(key);
  if (existing) return existing;
  const work = desktop.prepareExtension().then(result => {
    if (result.state === 'prepared') prepared.add(key);
    return result;
  }).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
