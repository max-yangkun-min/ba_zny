import { readFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const DEFAULT_BA_URL = 'https://agent.preview.bladeai.com.cn';
const schema = z.object({
  port: z.number().int().min(1).max(65535).default(3100),
  publicUrl: z.url().default('http://localhost:5173'),
  baUrl: z.url().default(DEFAULT_BA_URL),
  dataDir: z.string().default('./data'),
});
// Management roles execute work through workers; disable the existing execution entry points.
export const MANAGEMENT_DISABLED_TOOLS = ['bash:Bash', 'bash:BgBash', 'file_ops:Write', 'file_ops:Edit', 'workspace:CD', 'search:WebSearch', 'webfetch:WebFetch', 'builtin:RenderHtml', 'builtin:ExitPlanMode', 'headless:submit_result', 'skill:ReadSkill', 'lazy:search', 'lazy:run', 'code:run'];
export const DISABLED_TOOLS = ['fork:Agent', 'workflow:run', 'platform:schedule'];
/**
 * Data belongs to one BA: accounts, tokens, sessions and model settings are only
 * meaningful on the server that issued them, and BA account systems are fully
 * separate. Each endpoint therefore gets its own directory under `dataDir`, so
 * pointing `baUrl` at another BA starts from that BA's own state instead of
 * mixing the two or discarding either one.
 *
 * The directory is named after the host, which is what people recognise. Hosts
 * are unique per BA in practice, so two endpoints sharing one host (the same
 * name over both http and https) would share a directory; that is accepted
 * rather than adding a scheme prefix nobody reads.
 */
export function dataDirFor(dataDir: string, baUrl: string) {
  return join(resolve(dataDir), new URL(baUrl).host);
}
export function adoptLegacyDataDir(dataDir: string, baUrl: string) {
  const target = dataDirFor(dataDir, baUrl);
  const legacy = resolve(dataDir);
  const from = (entry: string) => join(legacy, entry);
  const to = (entry: string) => join(target, entry);
  const settled = () => existsSync(to('assistant.sqlite'));
  if (settled() || !existsSync(from('assistant.sqlite'))) return target;
  const recorded = existsSync(from('endpoint')) ? readFileSync(from('endpoint'), 'utf8').trim() : DEFAULT_BA_URL;
  if (recorded !== baUrl) return target;
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const entry of ['assistant.sqlite', 'assistant.sqlite-wal', 'assistant.sqlite-shm', 'key', 'files', 'endpoint']) {
    if (existsSync(from(entry)) && !existsSync(to(entry))) renameSync(from(entry), to(entry));
  }
  return target;
}
export function loadConfig() {
  const filename = process.argv.find(a => a.startsWith('--config='))?.slice(9) ?? 'config.local.json';
  const config = schema.parse(existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : {});
  const baUrl = new URL(config.baUrl).origin;
  return { ...config, publicUrl: new URL(config.publicUrl).origin, baUrl, dataDir: adoptLegacyDataDir(config.dataDir, baUrl) };
}
export type Config = ReturnType<typeof loadConfig>;
