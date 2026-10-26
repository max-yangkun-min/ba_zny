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


export interface ExtensionStatus {
  state: "prepared" | "updating" | "idle" | "failed"
  buildId?: string
  detail?: string
}

export class ExtensionManager {
  private status: ExtensionStatus = { state: "idle" }
  private preparation: Promise<void> | null = null
  private preparationAbort?: AbortController
  private serverRevision = 0

  getStatus(): ExtensionStatus {
    return this.status
  }

  async restoreStatus(): Promise<void> {
    const revision = this.serverRevision
    const buildId = await readBuildId(extensionFolder())
    if (buildId && !this.preparation && revision === this.serverRevision && this.status.state === "idle") {
      this.status = { state: "prepared", buildId }
    }
  }

  async invalidatePreparation(): Promise<void> {
    this.serverRevision++
    this.preparationAbort?.abort()
    await this.preparation
    this.status = { state: "idle" }
  }

  prepareFromZip(zipBytes: Uint8Array, serverUrl: string): Promise<void> {
    if (this.preparation) return this.preparation
    const revision = this.serverRevision
    const abort = new AbortController()
    this.preparationAbort = abort
    this.status = { state: "updating" }
    this.preparation = this.prepare(zipBytes, serverUrl, revision, abort.signal).finally(() => {
      this.preparation = null
      this.preparationAbort = undefined
    })
    return this.preparation
  }

  private async prepare(zipBytes: Uint8Array, serverUrl: string, revision: number, signal: AbortSignal): Promise<void> {
    let staging: string | undefined
    try {
      staging = await createStagingDir()
      const zipPath = join(staging, "extension.zip")
      await writeFile(zipPath, zipBytes)

      const extracted = join(staging, "extracted")
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${quotePowerShellLiteral(zipPath)}' -DestinationPath '${quotePowerShellLiteral(extracted)}' -Force`,
        ],
        { windowsHide: true, timeout: 120000, signal },
      )

      await assertExtractedTreeSafe(extracted)

      await injectServerUrl(extracted, serverUrl)

      if (revision !== this.serverRevision) return
      await commitExtensionDir(extracted, extensionFolder())
      this.status = { state: "prepared", buildId: await readBuildId(extensionFolder()) }
    } catch (error) {
      this.status = {
        state: "failed",
        detail: error instanceof Error && 'killed' in error && error.killed
          ? "扩展准备超时，请重试"
          : error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (staging) await cleanupStagingDir(staging)
    }
  }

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
    const result = await execFileAsync("where.exe", [executableName], { windowsHide: true, timeout: 5000 })
    candidates.push(
      ...result.stdout
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean),
    )
  } catch {
  }
  try {
    const result = await execFileAsync("reg.exe", ["query", appPathKey, "/ve"], { windowsHide: true, timeout: 5000 })
    const match = result.stdout.match(/REG_SZ\s+(.+)\s*$/im)
    if (match?.[1]) candidates.unshift(match[1].trim())
  } catch {
  }
  try {
    const machineKey = appPathKey.replace(/^HKCU\\/, "HKLM\\")
    const result = await execFileAsync("reg.exe", ["query", machineKey, "/ve"], { windowsHide: true, timeout: 5000 })
    const match = result.stdout.match(/REG_SZ\s+(.+)\s*$/im)
    if (match?.[1]) candidates.unshift(match[1].trim())
  } catch {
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
