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

const pnpm = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "pnpm"
const pnpmArgs = process.platform === "win32" ? ["/d", "/s", "/c", "pnpm"] : []

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts })
}

run(pnpm, [...pnpmArgs, "run", "build"])

const candidates = [
  process.env.BLADE_DAEMON_BIN,
  join(root, "..", "..", "..", "builtin", "clis", "blade-cli", "dist", "blade.exe"),
].filter(Boolean)

const daemonDest = join(root, "resources", "daemon", "blade.exe")
let found = false
for (const candidate of candidates) {
  if (candidate && existsSync(candidate)) {
    mkdirSync(dirname(daemonDest), { recursive: true })
    copyFileSync(candidate, daemonDest)
    found = true
    break
  }
}
if (!found) {
  console.error("未找到 daemon 二进制：设置 BLADE_DAEMON_BIN 或先构建 blade.exe")
  process.exit(1)
}

run(pnpm, [...pnpmArgs, "exec", "electron-builder", "--config", "electron-builder.yml", "--win", "--publish", "never"])

rmSync(join(root, "resources"), { recursive: true, force: true })

console.log("installer build: done (见 release/)")
