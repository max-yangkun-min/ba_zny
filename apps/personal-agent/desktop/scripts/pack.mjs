import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { prepareAgentDesktop } from '../../../../web/apps/desktop/scripts/prepare-agent-desktop.mjs';
import { resolve } from 'node:path';
const pnpm = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : 'pnpm';
const prefix = process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm'] : [];
function run(args) { execFileSync(pnpm, [...prefix, ...args], { stdio: 'inherit' }); }
const mac = process.argv.includes('--mac');
if (mac && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw new Error('macOS 打包需要在 Apple Silicon Mac 上执行');
const binaryName = mac ? 'blade' : 'blade.exe';
const packagePath = resolve('package.json');
const originalPackage = readFileSync(packagePath, 'utf8');
const releaseVersion = process.env.PA_DESKTOP_VERSION?.trim();
if (releaseVersion && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(releaseVersion)) throw new Error(`Invalid PA_DESKTOP_VERSION: ${releaseVersion}`);
if (releaseVersion) {
  const packageJson = JSON.parse(originalPackage);
  packageJson.version = releaseVersion;
  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
}
const binary = process.env.BLADE_DAEMON_BIN ? resolve(process.env.BLADE_DAEMON_BIN) : resolve(`../../../builtin/clis/blade-cli/dist/${binaryName}`);
mkdirSync('resources/daemon', { recursive: true });
mkdirSync('resources/agent-desktop', { recursive: true });
try {
  run(['run', 'build']);
  copyFileSync(binary, `resources/daemon/${binaryName}`);
  await prepareAgentDesktop(resolve('.'), !mac);
  const target = mac ? ['--mac', '--arm64', '--config.forceCodeSigning=true'] : ['--win', '--x64'];
  run(['exec', 'electron-builder', '--config', 'electron-builder.yml', ...target, '--publish', 'never']);
} finally {
  rmSync('resources', { recursive: true, force: true });
  if (releaseVersion) writeFileSync(packagePath, originalPackage);
}
