import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({ folder: "", unpack: vi.fn() }))
vi.mock("electron", () => ({ clipboard: {}, shell: {} }))
vi.mock("./settings", () => ({ extensionFolder: () => fixture.folder }))
vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
  execFile: (_command: string, args: string[], options: { signal: AbortSignal }, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    const extracted = /-DestinationPath '([^']+)'/.exec(args.join(" "))![1]
    void fixture.unpack(extracted, options.signal).then(() => callback(null, "", ""), (error: Error) => callback(error, "", ""))
  },
}))
import { ExtensionManager } from "./extension-manager"

let root: string
async function packageFiles(folder: string, buildId: string) {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "fixture" }))
  await writeFile(join(folder, "config.js"), `export const DEFAULT_BA_URL = "old";\nexport const EXTENSION_BUILD_ID = "${buildId}";`)
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "extension-manager-test-"))
  fixture.folder = join(root, "extension")
  fixture.unpack.mockReset().mockImplementation((folder: string) => packageFiles(folder, "new"))
})
afterEach(() => rm(root, { recursive: true, force: true }))

it("coalesces automatic and manual preparation and restores the actual committed build", async () => {
  const entered = gate()
  const finish = gate()
  fixture.unpack.mockImplementation(async (folder: string) => {
    entered.release()
    await finish.promise
    await packageFiles(join(folder, "blade-browser-extension"), "new")
  })
  const manager = new ExtensionManager()
  const automatic = manager.prepareFromZip(new Uint8Array([1]), "https://a.test")
  await entered.promise
  const manual = manager.prepareFromZip(new Uint8Array([2]), "https://a.test")
  expect(manual).toBe(automatic)
  expect(manager.getStatus().state).toBe("updating")
  finish.release()
  await Promise.all([automatic, manual])
  expect(fixture.unpack).toHaveBeenCalledTimes(1)
  expect(manager.getStatus()).toEqual({ state: "prepared", buildId: "new" })
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"https://a.test"')
  const restarted = new ExtensionManager()
  await restarted.restoreStatus()
  expect(restarted.getStatus()).toEqual(manager.getStatus())
})

it("keeps PA's prepared extension separate from the Blade desktop directory", async () => {
  await packageFiles(fixture.folder, "blade-existing")
  const paFolder = join(root, "pa-extension")
  const manager = new ExtensionManager(paFolder)
  await manager.prepareFromZip(new Uint8Array([1]), "http://dev16.test")
  expect(manager.getFolder()).toBe(paFolder)
  expect(await readFile(join(paFolder, "config.js"), "utf8")).toContain('"http://dev16.test"')
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"blade-existing"')
})

it("preserves the usable directory on failure and allows the next preparation to succeed", async () => {
  await packageFiles(fixture.folder, "old")
  fixture.unpack.mockRejectedValueOnce(new Error("unpack failed"))
  const manager = new ExtensionManager()
  await manager.prepareFromZip(new Uint8Array(), "https://a.test")
  expect(manager.getStatus().state).toBe("failed")
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"old"')
  await manager.prepareFromZip(new Uint8Array(), "https://a.test")
  expect(manager.getStatus()).toEqual({ state: "prepared", buildId: "new" })
})

it("discards extraction invalidated by switching servers and releases staging before the next preparation", async () => {
  await packageFiles(fixture.folder, "old")
  const entered = gate()
  const finish = gate()
  let staging = ""
  fixture.unpack.mockImplementationOnce(async (folder: string) => {
    staging = folder
    entered.release()
    await finish.promise
    await packageFiles(folder, "obsolete")
  })
  const manager = new ExtensionManager()
  const previous = manager.prepareFromZip(new Uint8Array(), "https://a.test")
  await entered.promise
  const switched = manager.invalidatePreparation()
  finish.release()
  await Promise.all([previous, switched])
  expect(manager.getStatus().state).toBe("idle")
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"old"')
  await expect(readFile(join(staging, "config.js"))).rejects.toThrow()
  await manager.prepareFromZip(new Uint8Array(), "https://b.test")
  expect(manager.getStatus()).toEqual({ state: "prepared", buildId: "new" })
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"https://b.test"')
})

it("cancels a stuck extraction on server change, preserves the installed extension and permits retry", async () => {
  await packageFiles(fixture.folder, "old")
  const entered = gate()
  let staging = ""
  fixture.unpack.mockImplementationOnce((folder: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
    staging = folder
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
    entered.release()
  }))
  const manager = new ExtensionManager()
  const preparation = manager.prepareFromZip(new Uint8Array(), "https://a.test")
  await entered.promise
  await manager.invalidatePreparation()
  await preparation
  expect(manager.getStatus().state).toBe("idle")
  expect(await readFile(join(fixture.folder, "config.js"), "utf8")).toContain('"old"')
  await expect(readFile(join(staging, "config.js"))).rejects.toThrow()
  await manager.prepareFromZip(new Uint8Array(), "https://b.test")
  expect(manager.getStatus().state).toBe("prepared")
})
