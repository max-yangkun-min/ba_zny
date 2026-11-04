import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';

const root = new URL('..', import.meta.url).pathname;
const once = process.argv.includes('--once');
const port = Number(process.env.OA_PORT ?? 3102);
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

if (!process.env.OA_PUBLIC_URL) {
  // 生产模式没有 Vite；默认让 OAuth 回到正在服务的 API 端口。
  process.env.OA_PUBLIC_URL = `http://127.0.0.1:${port}`;
}

let server = null;
let stopping = false;
let building = false;
let pending = false;
let timer = null;
const watchers = [];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function portBusy(target) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port: target });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(400);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function assertPortFree() {
  if (await portBusy(port)) {
    console.error(`[start] 端口 ${port} 已被占用。`);
    console.error('[start] 先运行 pnpm run dev:stop，或设置 OA_PORT 换一个端口。');
    process.exit(1);
  }
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(output.trim().split('\n').slice(-40).join('\n') || `${command} 退出码 ${code}`));
    });
  });
}

async function build() {
  console.log('[start] 正在构建最新内容…');
  await run(pnpm, ['run', 'build']);
  console.log('[start] 构建完成');
}

async function stopServer() {
  if (!server) return;
  const current = server;
  server = null;
  current.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => current.once('exit', resolve)),
    sleep(3000),
  ]);
  if (current.exitCode === null) current.kill('SIGKILL');
}

async function startServer() {
  if (stopping) return;
  if (await portBusy(port)) {
    console.error(`[start] 端口 ${port} 已被占用，停止自动重启。先运行 pnpm run dev:stop。`);
    process.exit(1);
  }
  const child = spawn(process.execPath, ['dist/server/index.js'], { cwd: root, stdio: 'inherit', env: process.env });
  server = child;
  console.log(`[start] 服务已启动：http://127.0.0.1:${port}`);
  child.once('exit', (code, signal) => {
    if (stopping || server !== child) return;
    server = null;
    console.error(`[start] 服务退出（${code ?? signal}），1 秒后重启…`);
    setTimeout(() => { if (!stopping) void startServer(); }, 1000);
  });
}

async function rebuildAndRestart() {
  if (building) { pending = true; return; }
  building = true;
  try {
    await build();
    await stopServer();
    await startServer();
  } catch (error) {
    console.error(`[start] ${error.message}`);
    console.error('[start] 构建失败，继续使用上一次成功的版本；修好后保存会自动重试。');
  } finally {
    building = false;
    if (pending) { pending = false; void rebuildAndRestart(); }
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => { void rebuildAndRestart(); }, 300);
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  for (const watcher of watchers) watcher.close();
  await stopServer();
  console.log('\n[start] 已停止');
  process.exit(0);
}

process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });

await assertPortFree();
await build();
await startServer();

if (once) {
  console.log('[start] --once：只构建并启动，不监听文件变化。');
} else {
  for (const target of ['server', 'shared', 'web']) {
    const watcher = watch(join(root, target), { recursive: true }, (_event, file) => {
      if (!file) return;
      if (String(file).includes('node_modules') || String(file).startsWith('dist') || String(file).startsWith('data')) return;
      console.log(`\n[start] 检测到 ${target}/${file} 变化`);
      schedule();
    });
    watchers.push(watcher);
  }
  for (const file of ['index.html', 'vite.config.ts']) {
    const watcher = watch(join(root, file), () => { console.log(`\n[start] 检测到 ${file} 变化`); schedule(); });
    watchers.push(watcher);
  }
  console.log('[start] 监听 server/、shared/、web/，保存后自动重建并重启；Ctrl-C 退出。');
}
