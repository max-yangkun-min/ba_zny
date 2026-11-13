import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Match the Windows binary exercised in #4227. Download only at build time;
// the installed client does not need internet access to run the bundled tool.
const version = '1.2.0';
const sha256 = 'a4199f741a441cedd349bf56c5eba01783b1261258b498efeb7ec9945220c3e8';
const download = `https://github.com/vercel-labs/agent-desktop/releases/download/v${version}/agent-desktop-v${version}-x86_64-pc-windows-msvc.tar.gz`;

export async function prepareAgentDesktop(root, windows) {
  const destination = join(root, 'resources', 'agent-desktop');
  mkdirSync(destination, { recursive: true });
  // Preserve macOS packaging without claiming its adapter has been tested.
  if (!windows) return;
  copyFileSync(fileURLToPath(new URL('./vendor/agent-desktop/LICENSE', import.meta.url)), join(destination, 'LICENSE'));
  const name = 'agent-desktop.exe';
  if (process.env.AGENT_DESKTOP_BIN) {
    const candidate = process.env.AGENT_DESKTOP_BIN;
    if (!existsSync(candidate)) throw new Error('AGENT_DESKTOP_BIN 指向的桌面工具不存在');
    copyFileSync(candidate, join(destination, name));
    return;
  }
  const temporary = mkdtempSync(join(tmpdir(), 'blade-agent-desktop-'));
  try {
    const response = await fetch(download, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`agent-desktop 下载失败（${response.status}）`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error('agent-desktop SHA-256 校验失败');
    const path = join(temporary, 'agent-desktop.tar.gz');
    writeFileSync(path, archive);
    execFileSync('tar', ['-xzf', path, '-C', temporary], { stdio: 'inherit' });
    copyFileSync(join(temporary, name), join(destination, name));
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}
