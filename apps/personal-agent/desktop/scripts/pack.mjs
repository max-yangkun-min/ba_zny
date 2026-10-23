import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const pnpm = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : 'pnpm';
const prefix = process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm'] : [];
function run(args) { execFileSync(pnpm, [...prefix, ...args], { stdio: 'inherit' }); }
const packagePath = resolve('package.json');
const originalPackage = readFileSync(packagePath, 'utf8');
const releaseVersion = process.env.PA_DESKTOP_VERSION?.trim();
if (releaseVersion && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(releaseVersion)) throw new Error(`Invalid PA_DESKTOP_VERSION: ${releaseVersion}`);
if (releaseVersion) {
  const packageJson = JSON.parse(originalPackage);
  packageJson.version = releaseVersion;
  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
}
const binary = process.env.BLADE_DAEMON_BIN ? resolve(process.env.BLADE_DAEMON_BIN) : resolve('../../../builtin/clis/blade-cli/dist/blade.exe');
mkdirSync('resources/daemon', { recursive: true });
try {
  run(['run', 'build']);
  copyFileSync(binary, 'resources/daemon/blade.exe');
  run(['exec', 'electron-builder', '--config', 'electron-builder.yml', '--win', '--x64', '--publish', 'never']);
} finally {
  rmSync('resources', { recursive: true, force: true });
  if (releaseVersion) writeFileSync(packagePath, originalPackage);
}
