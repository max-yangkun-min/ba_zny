import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Windows 安装包构建：
 *  1. 编译主进程/preload + 拷贝本地页面（复用 build 脚本）；
 *  2. 把内置 daemon 二进制放到 resources/daemon/blade.exe；
 *  3. electron-builder 打 NSIS 安装包。
 *
 * daemon 二进制来源：优先用 BLADE_DAEMON_BIN 环境变量（CI 里现场 go build 后传入），
 * 其次找仓库 builtin/clis/blade-cli/dist/blade.exe（本机已构建产物）。
 * 找不到则报错——安装包不能缺 daemon。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// Windows 上 execFileSync 需要 .cmd 后缀才能找到 pnpm。
// Node 22 on Windows can reject direct execution of the pnpm.cmd shim with
// EINVAL. Invoke it through cmd.exe so the installer build is reliable on a
// normal developer workstation as well as in CI.
const pnpm = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "pnpm"
const pnpmArgs = process.platform === "win32" ? ["/d", "/s", "/c", "pnpm"] : []

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts })
}

// 1. 编译 + 拷贝本地页面
run(pnpm, [...pnpmArgs, "run", "build"])

// 2. 准备 daemon 二进制
const candidates = [
  process.env.BLADE_DAEMON_BIN,
  join(root, "..", "..", "..", "builtin", "clis", "blade-cli", "dist", "blade.exe"),
].filter(Boolean)

const daemonDest = join(root, "resources", "daemon", "blade.exe")
let found = false
for (const candidate of candidates) {
  if (candidate && existsSync(candidate)) {
    mkdirSync(dirname(daemonDest), { recursive: true })
    // copyFileSync reliably replaces the generated staging binary on Windows;
    // cpSync can fail with a spurious `operation completed successfully` when
    // the previous staging file has a Windows executable handle.
    copyFileSync(candidate, daemonDest)
    found = true
    break
  }
}
if (!found) {
  console.error("未找到 daemon 二进制：设置 BLADE_DAEMON_BIN 或先构建 blade.exe")
  process.exit(1)
}

// 3. 打安装包
run(pnpm, [...pnpmArgs, "exec", "electron-builder", "--config", "electron-builder.yml", "--win"])

// 清理临时 resources（不提交）
rmSync(join(root, "resources"), { recursive: true, force: true })

console.log("installer build: done (见 release/)")
