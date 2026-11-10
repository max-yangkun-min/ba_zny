import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, realpathSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(appRoot, '../../web');
const target = process.argv[2];
if (!target) throw new Error('Usage: pnpm package:production <absolute-output-directory>');
// Keep the isolation check independent of symlink aliases such as macOS /tmp.
mkdirSync(resolve(target), { recursive: true });
const output = realpathSync(resolve(target));
// A dedicated deploy lockfile avoids legacy bin paths relative to the source workspace.
const result = spawnSync('pnpm', ['--filter', '@agent/personal-agent', '--prod', 'deploy', '--config.inject-workspace-packages=true', output], { cwd: workspaceRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

for (const name of ['agent-client', 'agent-context']) {
  const sdkRoot = realpathSync(join(output, `node_modules/@blade-hq/${name}`));
  if (!sdkRoot.startsWith(output + sep)) throw new Error('SDK deployment must be isolated from the source workspace');
  const manifestPath = join(sdkRoot, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.exports = manifest.publishConfig.exports;
  for (const entry of Object.values(manifest.exports)) {
    if (!existsSync(join(sdkRoot, entry.import))) throw new Error('Build workspace dependencies before preparing production');
  }
  writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(`${manifestPath}.tmp`, manifestPath);
}
