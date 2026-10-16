import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, normalize, resolve, sep } from "node:path"


export class ExtensionUnpackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExtensionUnpackError"
  }
}

const PACKAGE_PREFIX = "blade-browser-extension"

export function isSafeEntry(root: string, target: string): boolean {
  const normalizedRoot = resolve(normalize(root))
  const normalizedTarget = resolve(normalize(target))
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep)
}

export async function assertExtractedTreeSafe(root: string): Promise<number> {
  const normalizedRoot = resolve(root)
  let count = 0
  await walk(normalizedRoot, async (entryPath) => {
    const st = await lstat(entryPath)
    if (st.isSymbolicLink()) {
      // 解压出的符号链接可能指向目录外任意位置；浏览器加载该目录时会顺着链接读，
      // 等于把读取边界交给出包的不可信内容。一律拒绝，不尝试跟随。
      throw new ExtensionUnpackError(`包里包含符号链接：${entryPath}`)
    }
    if (!isSafeEntry(normalizedRoot, entryPath)) {
      throw new ExtensionUnpackError(`路径逃逸：${entryPath}`)
    }
    count++
  })
  if (count === 0) {
    throw new ExtensionUnpackError("包里没有可提交的内容")
  }
  return count
}

async function walk(root: string, visit: (path: string) => Promise<void>): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(root, entry.name)
    await visit(full)
    if (entry.isDirectory()) {
      await walk(full, visit)
    }
  }
}

export function validateManifest(content: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new ExtensionUnpackError("manifest.json 不是合法 JSON")
  }
  const manifest = parsed as { manifest_version?: unknown; name?: unknown }
  if (manifest.manifest_version !== 3) {
    throw new ExtensionUnpackError("manifest.json 缺少 manifest_version: 3")
  }
  if (typeof manifest.name !== "string" || manifest.name.length === 0) {
    throw new ExtensionUnpackError("manifest.json 缺少 name")
  }
}

export function withServerUrl(configSource: string, serverUrl: string): string {
  return configSource.replace(
    /export const DEFAULT_BA_URL = ".*?";/,
    `export const DEFAULT_BA_URL = ${JSON.stringify(serverUrl)};`,
  )
}

export function createStagingDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "blade-ext-"))
}

export function cleanupStagingDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true })
}

export async function commitExtensionDir(stagingDir: string, destDir: string): Promise<void> {
  const candidates = [stagingDir, join(stagingDir, PACKAGE_PREFIX)]
  for (const candidate of candidates) {
    const manifestContent = await readFile(join(candidate, "manifest.json"), "utf8").catch(
      () => null,
    )
    if (manifestContent === null) {
      continue
    }
    validateManifest(manifestContent)
    await assertExtractedTreeSafe(candidate)

    const tempDest = `${destDir}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const backupDest = `${destDir}.backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    await rm(tempDest, { recursive: true, force: true })
    await copyTree(candidate, tempDest)
    let movedOld = false
    try {
      if (await exists(destDir)) {
        await rename(destDir, backupDest)
        movedOld = true
      }
      await rename(tempDest, destDir)
      if (movedOld) {
        await rm(backupDest, { recursive: true, force: true })
      }
    } catch (error) {
      await rm(tempDest, { recursive: true, force: true })
      if (movedOld) {
        await rm(destDir, { recursive: true, force: true })
        await rename(backupDest, destDir).catch(() => undefined)
      }
      throw error
    }
    return
  }
  throw new ExtensionUnpackError("包里找不到 manifest.json")
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function copyTree(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true })
  const entries = await readdir(src, { withFileTypes: true })
  for (const entry of entries) {
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)
    if (entry.isDirectory()) {
      await copyTree(srcPath, destPath)
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath)
    }
  }
}
