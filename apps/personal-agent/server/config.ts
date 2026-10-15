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
export const DISABLED_TOOLS = ['fork:Agent', 'workflow:run', 'builtin:AskUserQuestion'];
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
/**
 * Move state written before endpoints had their own directory into the one the
 * configured endpoint uses.
 *
 * Deployments that predate this layout keep everything in `dataDir` itself, so
 * without this an upgrade would look up a directory that does not exist yet,
 * create an empty database and key beside the real one, and present every
 * existing account, conversation and schedule as gone.
 *
 * Only the default endpoint can be adopted without guessing: installs from
 * before this change either ran on that endpoint or on one they configured
 * themselves, and an install that configured its own address has an `endpoint`
 * file recording it. Anything else is left untouched for an operator to move.
 */
export function adoptLegacyDataDir(dataDir: string, baUrl: string) {
  const target = dataDirFor(dataDir, baUrl);
  const legacy = resolve(dataDir);
  const from = (entry: string) => join(legacy, entry);
  const to = (entry: string) => join(target, entry);
  // A target that already holds a database is settled, whatever else is in
  // `dataDir`: that is the normal case on every start after the first one.
  const settled = () => existsSync(to('assistant.sqlite'));
  if (settled() || !existsSync(from('assistant.sqlite'))) return target;
  // An existing but unusable target is not settled -- a crash between creating
  // it and the last rename leaves it there and incomplete, and treating that as
  // done would strand the database while a fresh key is written beside it,
  // making every stored token unreadable. The loop below resumes such a run.
  const recorded = existsSync(from('endpoint')) ? readFileSync(from('endpoint'), 'utf8').trim() : DEFAULT_BA_URL;
  if (recorded !== baUrl) return target;
  // The endpoint directory is nested inside `dataDir` itself, so the state is
  // moved entry by entry: renaming a directory onto its own child is invalid,
  // and `dataDir` may also hold unrelated files an operator put there. Entries
  // already moved are skipped so an interrupted move finishes on the next start.
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const entry of ['assistant.sqlite', 'assistant.sqlite-wal', 'assistant.sqlite-shm', 'key', 'files', 'endpoint']) {
    if (existsSync(from(entry)) && !existsSync(to(entry))) renameSync(from(entry), to(entry));
  }
  return target;
}
export function loadConfig() {
  const filename = process.argv.find(a => a.startsWith('--config='))?.slice(9) ?? 'config.local.json';
  const config = schema.parse(existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : {});
  // `baUrl` is the only source of the BA endpoint: the SDK client, the
  // authorization origin and the conversation links must all agree on it. Store
  // the origin so a trailing slash or path never splits the three apart.
  const baUrl = new URL(config.baUrl).origin;
  return { ...config, publicUrl: new URL(config.publicUrl).origin, baUrl, dataDir: adoptLegacyDataDir(config.dataDir, baUrl) };
}
export type Config = ReturnType<typeof loadConfig>;
