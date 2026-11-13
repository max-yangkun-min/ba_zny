import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), existsSync: vi.fn() }))
vi.mock("electron", () => ({ app: { getAppPath: () => "/desktop", getPath: () => "/profile" } }))
vi.mock("node:fs", () => ({ existsSync: mocks.existsSync, mkdirSync: vi.fn() }))
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }))
import { DaemonManager } from "./daemon-manager"

describe("managed daemon startup", () => {
  beforeEach(() => {
    mocks.spawn.mockReset()
    mocks.existsSync.mockReset().mockReturnValue(true)
  })

  it("keeps the client running and allows retry after a spawn error", async () => {
    const failed = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: undefined })
    const retry = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 1234 })
    mocks.spawn.mockReturnValueOnce(failed).mockReturnValueOnce(retry)
    const manager = new DaemonManager()
    await manager.connect("https://blade.example", { userId: "test", daemonKey: "test-key" })
    expect(() => failed.emit("error", new Error("EACCES"))).not.toThrow()
    expect(manager.getStatus()).toMatchObject({ state: "failed", pid: null })
    await manager.reconnect()
    expect(manager.getStatus()).toMatchObject({ state: "connecting", pid: 1234 })
    expect(manager.getStatus().agentDesktop.state).toBe("available")
    failed.emit("exit", 1)
    expect(manager.getStatus()).toMatchObject({ state: "connecting", pid: 1234 })
  })

  it("keeps a manual disconnect across refreshes and uses fresh credentials on explicit reconnect", async () => {
    const events = new EventEmitter()
    const child = Object.assign(events, {
      stderr: new EventEmitter(), pid: 1234, killed: false,
      kill() { this.killed = true; events.emit("exit", 0); return true },
    })
    mocks.spawn.mockReturnValue(child)
    const manager = new DaemonManager()
    const identity = { userId: "test", daemonKey: "old-key" }
    await manager.connect("https://blade.example", identity)
    await manager.disconnectManually()
    await manager.connect("https://blade.example", identity)
    await manager.disconnectForAuthChange()
    await manager.connect("https://blade.example", { userId: "next", daemonKey: "new-key" })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(manager.getStatus()).toMatchObject({ state: "disconnected", pid: null })
    const retry = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 4321 })
    mocks.spawn.mockReturnValue(retry)
    await manager.reconnect()
    expect(mocks.spawn).toHaveBeenCalledTimes(2)
    expect(mocks.spawn.mock.calls[1][1]).toContain("new-key")
    expect(manager.getStatus()).toMatchObject({ state: "connecting", pid: 4321 })
  })

  it("reports a real connection and returns to connecting after network loss", async () => {
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 1234 })
    mocks.spawn.mockReturnValue(child)
    const manager = new DaemonManager()
    await manager.connect("https://blade.example", { userId: "test", daemonKey: "key" })
    child.stderr.emit("data", "connec")
    expect(manager.getStatus().state).toBe("connecting")
    child.stderr.emit("data", "ted\n")
    expect(manager.getStatus().state).toBe("connected")
    child.stderr.emit("data", "connection error: read EOF, reconnecting in 1s\n")
    expect(manager.getStatus().state).toBe("connecting")
    child.stderr.emit("data", "connected\n")
    expect(manager.getStatus().state).toBe("connected")
    expect(mocks.spawn.mock.calls[0][2].windowsHide).toBe(true)
    const env = mocks.spawn.mock.calls[0][2].env
    const pathKey = Object.keys(env).find(key => process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH")!
    expect(env[pathKey]).toContain("agent-desktop")
    expect(env[pathKey]).toContain(process.env[pathKey])
    expect(Object.keys(env).filter(key => key.toLowerCase() === "path")).toHaveLength(1)
  })

  it("keeps command and file access when the desktop companion is missing", async () => {
    mocks.existsSync.mockImplementation((path: string) => !path.includes("agent-desktop"))
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 1234 })
    mocks.spawn.mockReturnValue(child)
    const manager = new DaemonManager()
    await manager.connect("https://blade.example", { userId: "test", daemonKey: "key" })
    child.stderr.emit("data", "connected\n")
    expect(manager.getStatus()).toMatchObject({ state: "connected", agentDesktop: { state: "unavailable" } })
    expect(manager.getStatus().agentDesktop.detail).toContain("未包含")
    expect(mocks.spawn.mock.calls[0][2].env).toEqual(process.env)
  })

})
