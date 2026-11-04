import net from 'node:net';

const ports = [3102, 5174];
const check = port => new Promise(resolve => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const done = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(400);
  socket.once('connect', () => done(true));
  socket.once('timeout', () => done(false));
  socket.once('error', () => done(false));
});

const busy = [];
for (const port of ports) if (await check(port)) busy.push(port);
if (busy.length) {
  console.error(`\n[dev] 端口已被占用：${busy.join(', ')}`);
  console.error('[dev] 通常是上一次 pnpm dev 没有退干净（Node 子进程还在）。');
  console.error('[dev] 先运行：pnpm run dev:stop\n');
  process.exit(1);
}
