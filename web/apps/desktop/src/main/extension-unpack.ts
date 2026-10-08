import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, normalize, resolve, sep } from "node:path"

/**
 * 插件 zip 的安全解压边界。
 *
 * 插件包来自鉴权下载的服务器内容，仍是不可信输入：解压先落 staging，逐个条目
 * 拒绝路径穿越和目录外写入，校验 manifest 后再提交到固定目录。任何一步失败保留
 * 旧目录，staging 清理掉。解压本身用系统自带 PowerShell Expand-Archive
 * （Windows 内置，不引入第三方运行时依赖），本模块只做校验与提交。
 */

export class ExtensionUnpackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExtensionUnpackError"
  }
}

/** 下载包内的顶层前缀目录（server 端 _build_extension_zip 打包约定）。 */
const PACKAGE_PREFIX = "blade-browser-extension"

/**
 * 纯函数：判断解压目标是否仍落在根目录内。条目名来自外部输入，带 ``../`` 或
 * 绝对路径就会写出根目录；规范化后再判相对关系。路径穿越回归测试用。
 */
export function isSafeEntry(root: string, target: string): boolean {
  const normalizedRoot = resolve(normalize(root))
  const normalizedTarget = resolve(normalize(target))
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep)
}

/**
 * 逐个条目拒绝路径穿越和目录外写入。解压由系统 PowerShell Expand-Archive 完成，
 * 这里在解压**之后、提交之前**遍历整棵 staging 树，把「../」、绝对路径、符号链接
 * 指向树外等逃逸一律挡掉——否则 isSafeEntry 只是一个没人调用的纯函数，穿越回归
 * 测试过了也没意义。返回包内已就位的条目总数（目录算 1 个）。
 */
export async function assertExtractedTreeSafe(root: string): Promise<number> {
  const normalizedRoot = resolve(root)
  let count = 0
  await walk(normalizedRoot, async (entryPath) => {
    // 用 lstat 而不是 stat：stat 会跟随符号链接，永远报 isSymbolicLink()=false，
    // 下面这个拒绝就成了死代码。lstat 才报告链接本身。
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

/** 校验 manifest 是合法 MV3 插件。 */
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

/**
 * 纯函数：按当前服务器地址改写 config.js，让插件默认连当前服务器。
 * 与 server 端 _packaged_extension_config 互补：客户端下载后重新注入。
 */
export function withServerUrl(configSource: string, serverUrl: string): string {
  return configSource.replace(
    /export const DEFAULT_BA_URL = ".*?";/,
    `export const DEFAULT_BA_URL = ${JSON.stringify(serverUrl)};`,
  )
}

/** 创建 staging 目录。 */
export function createStagingDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "blade-ext-"))
}

/** 清掉 staging 目录（幂等）。 */
export function cleanupStagingDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true })
}

/**
 * 在 staging 目录树里定位含 manifest.json 的目录，校验后整树提交到正式目录。
 *
 * 提交是原子的：先拷到一个同目录下的临时名字，整树拷完并校验通过后再改名替换。
 * 绝不能先删 destDir 再拷——拷贝中途失败会让正式目录只剩半棵树，「下载/解压失败
 * 保留旧包」的保证就此作废（见 extension-manager 的失败路径）。
 */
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

    // 每次提交都使用唯一临时目录，避免并发更新复用同一个名字。
    const tempDest = `${destDir}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const backupDest = `${destDir}.backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    await rm(tempDest, { recursive: true, force: true })
    await copyTree(candidate, tempDest)
    let movedOld = false
    try {
      // 同卷改名是 Windows 上可用的原子步骤；先把旧目录移到旁路，提交失败时可恢复。
      // 不能先 rm(destDir)，否则 rename 失败会留下半更新或空目录。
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
