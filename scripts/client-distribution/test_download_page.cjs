const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const html = readFileSync(`${__dirname}/index.html`, 'utf8');
const source = html.match(/function detectSystem\(device\) \{[\s\S]*?\n    \}/)[0];
const detect = runInNewContext(`(${source})`);
for (const [device, expected] of [
  [{ userAgentData: { platform: 'Windows' } }, 'Windows'],
  [{ userAgentData: { platform: 'Android' }, userAgent: 'Linux' }, 'Android'],
  [{ userAgentData: { platform: 'iOS' } }, 'iOS'],
  [{ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, 'Windows'],
  [{ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' }, 'Android'],
  [{ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }, 'iOS'],
  [{ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' }, 'iOS'],
  [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', maxTouchPoints: 5 }, 'iOS'],
  [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', maxTouchPoints: 0 }, 'macOS'],
  [{ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, 'Linux'],
  [{ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64)' }, 'ChromeOS'],
  [{ userAgent: '' }, null],
]) assert.equal(detect(device), expected, JSON.stringify(device));
console.log('系统识别检查通过（12 种设备信息）');
