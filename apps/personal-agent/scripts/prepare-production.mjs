import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, realpathSync, existsSync, renameSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(appRoot, '../../web');
const target = process.argv[2];
if (!target) throw new Error('Usage: pnpm package:production <absolute-output-directory>');
const output = resolve(target);
const result = spawnSync('pnpm', ['--filter', '@agent/personal-agent', '--prod', 'deploy', '--legacy', output], { cwd: workspaceRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

// Workspace exports point at TypeScript for development. Only the portable
// deployment copy uses the SDK's existing published JavaScript entry points.
const sdkRoot = realpathSync(join(output, 'node_modules/@blade-hq/agent-client'));
if (!sdkRoot.startsWith(output + sep)) throw new Error('SDK deployment must be isolated from the source workspace');
const manifestPath = join(sdkRoot, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.exports = manifest.publishConfig.exports;
for (const entry of Object.values(manifest.exports)) {
  if (!existsSync(join(sdkRoot, entry.import))) throw new Error('Build agent-client before preparing production');
}
writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
renameSync(`${manifestPath}.tmp`, manifestPath);
