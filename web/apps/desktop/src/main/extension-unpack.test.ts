import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  assertExtractedTreeSafe,
  commitExtensionDir,
  isSafeEntry,
  validateManifest,
  withServerUrl,
  ExtensionUnpackError,
} from "./extension-unpack"

const stagingDirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "blade-ext-test-"))
  stagingDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(stagingDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("isSafeEntry（路径穿越回归）", () => {
  const root = join(tmpdir(), "Blade", "browser-extension")

  it("放行根目录内的目标", () => {
    expect(isSafeEntry(root, join(root, "manifest.json"))).toBe(true)
    expect(isSafeEntry(root, join(root, "src", "bg", "auth.js"))).toBe(true)
    expect(isSafeEntry(root, root)).toBe(true)
  })

  it("拒绝 ../ 穿越到目录外", () => {
    expect(isSafeEntry(root, join(root, "..", "..", "evil.js"))).toBe(false)
    expect(isSafeEntry(root, join("..", "..", "evil.js"))).toBe(false)
  })

  it("拒绝绝对路径穿越", () => {
    expect(isSafeEntry(root, join(tmpdir(), "outside", "evil.js"))).toBe(false)
  })

  it("拒绝前缀撞名的兄弟目录", () => {
    expect(isSafeEntry(root, join(`${root}-evil`, "manifest.json"))).toBe(false)
  })
})

describe("validateManifest", () => {
  it("接受合法 MV3 manifest", () => {
    expect(() => validateManifest('{"manifest_version":3,"name":"Blade 浏览器助手"}')).not.toThrow()
  })

  it("拒绝非 JSON", () => {
    expect(() => validateManifest("not json")).toThrow(ExtensionUnpackError)
  })

  it("拒绝非 MV3", () => {
    expect(() => validateManifest('{"manifest_version":2,"name":"x"}')).toThrow(ExtensionUnpackError)
  })

  it("拒绝缺 name", () => {
    expect(() => validateManifest('{"manifest_version":3}')).toThrow(ExtensionUnpackError)
  })
})

describe("withServerUrl", () => {
  it("改写 DEFAULT_BA_URL", () => {
    const source = 'export const DEFAULT_BA_URL = "http://localhost:8020";'
    expect(withServerUrl(source, "https://agent.bladeai.com.cn")).toBe(
      'export const DEFAULT_BA_URL = "https://agent.bladeai.com.cn";',
    )
  })

  it("保留其它配置行不变", () => {
    const source = [
      'export const DEFAULT_BA_URL = "http://localhost:8020";',
      'export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";',
    ].join("\n")
    const out = withServerUrl(source, "https://x.example")
    expect(out).toContain('export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";')
    expect(out).toContain('export const DEFAULT_BA_URL = "https://x.example";')
  })
})

describe("assertExtractedTreeSafe（解压后整树校验，穿越回归真正落地）", () => {
  it("放行正常解压树", async () => {
    const dir = await tempDir()
    await mkdir(join(dir, "src"), { recursive: true })
    await writeFile(join(dir, "manifest.json"), "{}")
    await writeFile(join(dir, "src", "a.js"), "1")
    await expect(assertExtractedTreeSafe(dir)).resolves.toBeGreaterThan(0)
  })

  it("拒绝符号链接", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "manifest.json"), "{}")
    const outside = join(dir, "..", "outside.txt")
    await writeFile(outside, "x")
    try {
      await symlink(outside, join(dir, "link"))
    } catch {
      // Windows 默认不开启符号链接权限（需要开发者模式/管理员），建不出来就跳过，
      // 不把环境限制误报成代码问题。
      return
    }
    try {
      await expect(assertExtractedTreeSafe(dir)).rejects.toThrow(ExtensionUnpackError)
    } finally {
      await rm(outside, { force: true })
    }
  })

  it("拒绝空目录（没有可提交内容）", async () => {
    const dir = await tempDir()
    await expect(assertExtractedTreeSafe(dir)).rejects.toThrow(ExtensionUnpackError)
  })
})

describe("commitExtensionDir（原子提交：失败保留旧目录）", () => {
  async function makeExt(src: string) {
    await writeFile(join(src, "manifest.json"), '{"manifest_version":3,"name":"Blade"}')
    await writeFile(join(src, "config.js"), 'export const DEFAULT_BA_URL = "http://x";')
  }

  it("成功后正式目录等于新内容", async () => {
    const src = await tempDir()
    const dest = await tempDir()
    await makeExt(src)
    await commitExtensionDir(src, dest)
    expect(await readFile(join(dest, "config.js"), "utf8")).toContain("http://x")
  })

  it("提交失败不清空已有正式目录", async () => {
    const src = await tempDir()
    const dest = await tempDir()
    // 旧目录已有可用内容
    await writeFile(join(dest, "manifest.json"), '{"manifest_version":3,"name":"Old"}')
    await writeFile(join(dest, "old.txt"), "keep-me")
    // 新包 manifest 非法 -> 校验失败
    await writeFile(join(src, "manifest.json"), "not json")
    await expect(commitExtensionDir(src, dest)).rejects.toThrow(ExtensionUnpackError)
    // 旧目录原样保留
    expect(await readFile(join(dest, "old.txt"), "utf8")).toBe("keep-me")
    expect(await readFile(join(dest, "manifest.json"), "utf8")).toBe(
      '{"manifest_version":3,"name":"Old"}',
    )
  })
})
