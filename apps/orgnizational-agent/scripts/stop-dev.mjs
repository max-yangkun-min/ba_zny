import { execFileSync } from 'node:child_process';

const ports = [3102, 5174];
const pids = new Set();

// pnpm start 的监听进程不在端口上，但会反复拉起服务子进程；一并停掉。
for (const pattern of ['node scripts/start.mjs', 'dist/server/index.js']) {
  try {
    const output = execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
    for (const line of output.split('\n')) if (/^\d+$/.test(line.trim())) pids.add(Number(line.trim()));
  } catch {
    // No match.
  }
}

for (const port of ports) {
  try {
    const output = execFileSync('lsof', ['-nP', `-tiTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim();
    for (const line of output.split('\n')) if (/^\d+$/.test(line.trim())) pids.add(Number(line.trim()));
  } catch {
    // lsof returns 1 when nothing is listening.
  }
}

if (!pids.size) {
  console.log('[dev] 3102 和 5174 都没有监听进程，不需要清理。');
  process.exit(0);
}

console.log(`[dev] 停止占用 3102/5174 的进程：${[...pids].join(', ')}`);
for (const pid of pids) {
  try { process.kill(pid, 'SIGTERM'); } catch {}
}
await new Promise(resolve => setTimeout(resolve, 600));
for (const pid of pids) {
  try { process.kill(pid, 'SIGKILL'); } catch {}
}
console.log('[dev] 已清理。现在可以重新 pnpm dev。');
