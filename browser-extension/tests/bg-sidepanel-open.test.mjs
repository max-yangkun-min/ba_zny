import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../background.js', import.meta.url), 'utf8');
const start = source.indexOf('async function openSidePanelForGroupTab(');
const end = source.indexOf('\nasync function ', start + 1);
assert.ok(start >= 0 && end > start);

// Exercise the production helper without starting the whole service worker.
for (const failure of [null, 'open', 'setOptions', 'missing-open', 'disabled']) {
  for (const windowId of [12, undefined]) {
    const calls = [];
    const sidePanel = Object.fromEntries(['open', 'setOptions'].map((name) => [name, async () => {
      calls.push(name);
      if (failure === name) throw new Error('browser rejected request');
    }]));
    if (failure === 'missing-open') delete sidePanel.open;
    const open = vm.runInNewContext(`${source.slice(start, end)}; openSidePanelForGroupTab`, {
      FEATURE_FLAGS: { sidePanel: failure !== 'disabled' },
      chrome: { sidePanel, tabs: { get: async () => ({ windowId: 12 }) } },
      console: { warn() {} },
    });
    const result = open(1, windowId);
    if (windowId !== undefined && failure !== 'disabled' && failure !== 'missing-open') {
      assert.equal(calls[0], 'open', 'open must start before any await to retain the user gesture');
    }
    assert.equal(await result, failure === null, `failure=${failure}, windowId=${windowId}`);
  }
}
assert.match(source, /const opened = await openSidePanelForGroupTab\(sender\.tab\.id, sender\.tab\.windowId\);\s*if \(!opened\) throw/);
console.log('side panel success, failure and unsupported cases passed');
