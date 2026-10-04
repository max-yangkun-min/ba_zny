// Explicit offline gate: browser integration tests have their own script.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const nodeTests = [
  "bg-actions-click.test.mjs",
  "bg-actions-cursor.test.mjs",
  "bg-actions-drag.test.mjs",
  "bg-actions-evaluate.test.mjs",
  "bg-actions-form.test.mjs",
  "bg-actions-navigate.test.mjs",
  "bg-actions-scroll.test.mjs",
  "bg-actions-text.test.mjs",
  "bg-actions-upload.test.mjs",
  "bg-auth.test.mjs",
  "bg-cdp.test.mjs",
  "bg-connection.test.mjs",
  "bg-control.test.mjs",
  "bg-geometry.test.mjs",
  "bg-indicators.test.mjs",
  "bg-observe-screenshot.test.mjs",
  "bg-observe.test.mjs",
  "bg-sidepanel-open.test.mjs",
  "bg-text-target.test.mjs",
  "bg-util.test.mjs",
  "bot-overlay-stage2.test.mjs",
  "release-version.test.mjs",
  "sidepanel-send-contract.test.mjs",
  "sidepanel-smoke.test.mjs",
  "sidepanel-window.test.mjs"
].map((name) => `browser-extension/tests/${name}`);
const sdkTest = 'browser-extension/tests/sidepanel-sdk-contract.test.ts';
const vitest = 'web/packages/agent-client/node_modules/vitest/vitest.mjs';
// Missing paths or an empty selection must fail instead of silently skipping.
if (nodeTests.length === 0) throw new Error('No extension unit tests selected');
for (const file of [...nodeTests, sdkTest, vitest]) {
  if (!existsSync(path.join(root, file))) throw new Error(`Missing extension test input: ${file}`);
}
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Extension unit gate: ${nodeTests.length} Node files + 1 SDK contract file (no browser tests)`);
run(['--test', ...nodeTests]);
// Vitest fails on an unmatched selection by default; never use --passWithNoTests.
run([vitest, 'run', sdkTest, '--root', root]);
