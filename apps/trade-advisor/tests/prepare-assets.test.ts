import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('prepares the installed SDK stylesheet without workspace SDK sources or build tools', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'trade-advisor-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'public'));
  mkdirSync(join(root, 'node_modules', '@blade-hq'), { recursive: true });
  symlinkSync(realpathSync(new URL('../node_modules/@blade-hq/agent-react', import.meta.url)), join(root, 'node_modules', '@blade-hq', 'agent-react'), 'junction');
  const script = join(root, 'scripts', 'prepare-assets.mjs');
  copyFileSync(new URL('../scripts/prepare-assets.mjs', import.meta.url), script);

  execFileSync(process.execPath, [script], { cwd: root });

  const require = createRequire(import.meta.url);
  const expected = readFileSync(require.resolve('@blade-hq/agent-react/style.full.css'));
  assert.ok(expected.length > 0);
  assert.deepEqual(readFileSync(join(root, 'public', 'agent-chat.css')), expected);
});
