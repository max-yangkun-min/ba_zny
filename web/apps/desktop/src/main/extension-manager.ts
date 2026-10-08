import { clipboard, shell } from "electron"
import { execFile, spawn } from "node:child_process"
import { access, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  assertExtractedTreeSafe,
  cleanupStagingDir,
  commitExtensionDir,
  createStagingDir,
  withServerUrl,
  ExtensionUnpackError,
} from "./extension-unpack"
import { extensionFolder } from "./settings"

const execFileAsync = promisify(execFile)

/**
 * 插件包的准备与更新。
 *
 * 下载走 Web 侧（BladeClient 带 token），主进程只接收 zip bytes，做 staging 解压 +
 * 安全校验 + 提交到固定目录 + 注入 config.js 的当前服务器地址。这样主进程无需持有
 * 用户 token 去调 /api/browser/extension.zip。
 */

export interface ExtensionStatus {
  // 文件已准备 / 更新中 / 未准备 / 失败
  state: "prepared" | "updating" | "idle" | "failed"
  // 已准备目录的构建标识（服务端注入的 manifest 内容 hash），供「更新已生效」比对。
  buildId?: string
  detail?: string
}

export class ExtensionManager {
  private status: ExtensionStatus = { state: "idle" }
  private preparation: Promise<void> | null = null
  private serverRevision = 0

  getStatus(): ExtensionStatus {
    return this.status
  }

  /** 应用启动时恢复固定目录中的已准备状态，避免重启后错误显示为“未准备”。 */
  async restoreStatus(): Promise<void> {
    const revision = this.serverRevision
    const buildId = await readBuildId(extensionFolder())
    if (buildId && !this.preparation && revision === this.serverRevision && this.status.state === "idle") {
      this.status = { state: "prepared", buildId }
    }
  }

  /** 换服务器前使旧准备失效，并等它释放固定目录的所有权。 */
  async invalidatePreparation(): Promise<void> {
    this.serverRevision++
    await this.preparation
    this.status = { state: "idle" }
  }

  /** 自动和手动入口共享同一个在途准备，失败后可以重新尝试。 */
  prepareFromZip(zipBytes: Uint8Array, serverUrl: string): Promise<void> {
    if (this.preparation) return this.preparation
    const revision = this.serverRevision
    this.status = { state: "updating" }
    this.preparation = this.prepare(zipBytes, serverUrl, revision).finally(() => {
      this.preparation = null
    })
    return this.preparation
  }

  private async prepare(zipBytes: Uint8Array, serverUrl: string, revision: number): Promise<void> {
    let staging: string | undefined
    try {
      staging = await createStagingDir()
      const zipPath = join(staging, "extension.zip")
      await writeFile(zipPath, zipBytes)

      // 用系统内置 PowerShell 解压到 staging/extracted。
      const extracted = join(staging, "extracted")
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          // PowerShell paths are single-quoted; escape embedded apostrophes so
          // a Windows user profile such as `D:\O'Brien` cannot break the command.
          `Expand-Archive -LiteralPath '${quotePowerShellLiteral(zipPath)}' -DestinationPath '${quotePowerShellLiteral(extracted)}' -Force`,
        ],
        { windowsHide: true },
      )

      // 解压产物是不可信输入：提交前先整树扫描，拒绝路径穿越/目录外写入/符号链接。
      // 这步必须在 Expand-Archive 之后、任何提交动作之前做。
      await assertExtractedTreeSafe(extracted)

      // 提交前注入 config.js 的当前服务器地址（在 staging 里改，不碰正式目录）。
      await injectServerUrl(extracted, serverUrl)

      if (revision !== this.serverRevision) return
      await commitExtensionDir(extracted, extensionFolder())
      // buildId 从已提交的正式目录读，保证「更新已生效」比对的标识和实际落盘的
      // 文件一致（staging 解压层有时会多包一层前缀目录）。
      this.status = { state: "prepared", buildId: await readBuildId(extensionFolder()) }
    } catch (error) {
      this.status = {
        state: "failed",
        detail: error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (staging) await cleanupStagingDir(staging)
    }
  }

  /** 打开固定目录，供引导页「打开文件夹」。 */
  async openFolder(): Promise<void> {
    const error = (await shell.openPath(extensionFolder())) as unknown as string
    if (error) {
      throw new Error(`打开插件目录失败：${error}`)
    }
  }

  getFolder(): string {
    return extensionFolder()
  }

  copyFolder(): void {
    clipboard.writeText(extensionFolder())
  }

  async openBrowser(browser: "chrome" | "edge"): Promise<void> {
    const url = browser === "edge" ? "edge://extensions" : "chrome://extensions"
    if (process.platform === "win32") {
      const executable = await findBrowserExecutable(browser)
      if (!executable) {
        throw new Error(`未找到 ${browser === "edge" ? "Microsoft Edge" : "Google Chrome"}，请手动打开 ${url}`)
      }
      await launchBrowser(executable, url)
      return
    }
    const error = (await shell.openExternal(url)) as unknown as string
    if (error) {
      throw new Error(`无法自动打开扩展管理页，请手动打开 ${url}`)
    }
  }
}

async function findBrowserExecutable(browser: "chrome" | "edge"): Promise<string | undefined> {
  const executableName = browser === "edge" ? "msedge.exe" : "chrome.exe"
  const candidates: string[] = []
  const appPathKey = browser === "edge"
    ? "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe"
    : "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe"
  try {
    const result = await execFileAsync("where.exe", [executableName], { windowsHide: true })
    candidates.push(
      ...result.stdout
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean),
    )
  } catch {
    // 浏览器未加入 PATH 时继续检查常见安装目录。
  }
  try {
    const result = await execFileAsync("reg.exe", ["query", appPathKey, "/ve"], { windowsHide: true })
    const match = result.stdout.match(/REG_SZ\s+(.+)\s*$/im)
    if (match?.[1]) candidates.unshift(match[1].trim())
  } catch {
    // 未注册 App Paths 时继续检查常见安装目录。
  }
  try {
    const machineKey = appPathKey.replace(/^HKCU\\/, "HKLM\\")
    const result = await execFileAsync("reg.exe", ["query", machineKey, "/ve"], { windowsHide: true })
    const match = result.stdout.match(/REG_SZ\s+(.+)\s*$/im)
    if (match?.[1]) candidates.unshift(match[1].trim())
  } catch {
    // 系统级 App Paths 不存在时继续检查常见安装目录。
  }

  const localAppData = process.env.LOCALAPPDATA
  const programFiles = process.env.PROGRAMFILES
  const programFilesX86 = process.env["PROGRAMFILES(X86)"]
  const vendor = browser === "edge" ? "Microsoft\\Edge" : "Google\\Chrome"
  for (const root of [localAppData, programFiles, programFilesX86]) {
    if (root) {
      candidates.push(join(root, vendor, "Application", executableName))
    }
  }

  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) {
      return candidate
    }
  }
  return undefined
}

function launchBrowser(executable: string, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const child = spawn(executable, [url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    })
    child.once("error", (error) => {
      if (!settled) {
        settled = true
        reject(new Error(`启动浏览器失败，请在浏览器地址栏打开 ${url}：${error.message}`))
      }
    })
    child.unref()
    // 给 Windows 一小段时间报告“文件不存在/无法启动”，避免误报已打开。
    setTimeout(() => {
      if (!settled) {
        settled = true
        resolve()
      }
    }, 150)
  })
}

function quotePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

/** 从已解包目录读取构建标识（config.js 里服务端注入的 EXTENSION_BUILD_ID）。 */
async function readBuildId(extracted: string): Promise<string | undefined> {
  const candidates = [extracted, join(extracted, "blade-browser-extension")]
  for (const candidate of candidates) {
    const configPath = join(candidate, "config.js")
    const source = await readFile(configPath, "utf8").catch(() => null)
    if (source === null) {
      continue
    }
    const match = /export const EXTENSION_BUILD_ID = "(.*?)";/.exec(source)
    if (match) {
      return match[1] || undefined
    }
  }
  return undefined
}

/**
 * 在 staging 目录树里定位 config.js 并改写 DEFAULT_BA_URL。
 * 不覆盖用户已保存的插件配置——config.js 只是打包默认值，插件的实际登录态在
 * chrome.storage.local。
 */
async function injectServerUrl(extracted: string, serverUrl: string): Promise<void> {
  const candidates = [extracted, join(extracted, "blade-browser-extension")]
  for (const candidate of candidates) {
    const configPath = join(candidate, "config.js")
    const source = await readFile(configPath, "utf8").catch(() => null)
    if (source === null) {
      continue
    }
    await writeFile(configPath, withServerUrl(source, serverUrl), "utf8")
    return
  }
  throw new ExtensionUnpackError("包里找不到 config.js")
}
