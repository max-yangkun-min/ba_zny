import { app } from "electron"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"


export interface MachineIdentity {
  userId: string
  daemonKey: string
}

export interface MachineStatus {
  state: "idle" | "connecting" | "connected" | "disconnected" | "failed"
  pid: number | null
  detail?: string
  agentDesktop: AgentDesktopStatus
}

export interface AgentDesktopStatus {
  state: "available" | "unavailable"
  detail: string
}

function daemonBinary(): string | null {
  const name = process.platform === "win32" ? "blade.exe" : "blade"
  const candidates = [
    process.env.BLADE_DAEMON_BIN,
    join(process.resourcesPath ?? "", "daemon", name),
    join(app.getAppPath(), "..", "..", "..", "builtin", "clis", "blade-cli", "dist", name),
  ].filter((p): p is string => typeof p === "string" && p.length > 0)
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * agent-desktop is a companion CLI for the managed daemon. Keeping it beside
 * the daemon and adding that directory to the daemon's PATH lets the existing
 * remote-computer execution path call it without exposing a second IPC surface
 * from the Electron renderer.
 */
export function agentDesktopBinary(): string | null {
  const name = process.platform === "win32" ? "agent-desktop.exe" : "agent-desktop"
  const candidates = [
    process.env.AGENT_DESKTOP_BIN,
    join(process.resourcesPath ?? "", "agent-desktop", name),
    join(app.getAppPath(), "resources", "agent-desktop", name),
    join(app.getAppPath(), "..", "..", "..", "agent-desktop", name),
  ].filter((p): p is string => typeof p === "string" && p.length > 0)
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

function agentDesktopStatus(binary: string | null): AgentDesktopStatus {
  return binary
    ? { state: "available", detail: "本机桌面工具已安装，操作前需检查权限和窗口状态" }
    : { state: "unavailable", detail: "客户端未包含本机桌面工具，请安装包含该工具的 Windows 测试包" }
}

export class DaemonManager {
  private child: ChildProcess | null = null
  private status: Omit<MachineStatus, "agentDesktop"> = { state: "idle", pid: null }
  private requestGeneration = 0
  private manuallyDisconnected = false
  private lastIdentity: { serverUrl: string; identity: MachineIdentity } | null = null

  getStatus(): MachineStatus {
    return { ...this.status, agentDesktop: agentDesktopStatus(agentDesktopBinary()) }
  }

  async connect(serverUrl: string, identity: MachineIdentity): Promise<void> {
    const generation = ++this.requestGeneration
    const previous = this.lastIdentity
    if (
      this.child &&
      (!previous ||
        previous.serverUrl !== serverUrl ||
        previous.identity.userId !== identity.userId ||
        previous.identity.daemonKey !== identity.daemonKey)
    ) {
      await this.stop()
    }
    if (generation !== this.requestGeneration) {
      return
    }
    this.lastIdentity = { serverUrl, identity }
    if (!this.manuallyDisconnected) {
      await this.spawnManaged(serverUrl, identity, generation)
    }
  }

  async disconnectForAuthChange(): Promise<void> {
    this.requestGeneration += 1
    this.lastIdentity = null
    await this.stop()
  }

  async disconnectManually(): Promise<void> {
    this.manuallyDisconnected = true
    this.requestGeneration += 1
    await this.stop()
  }

  async reconnect(): Promise<void> {
    this.manuallyDisconnected = false
    const previous = this.lastIdentity
    if (!previous) {
      this.status = { state: "failed", pid: null, detail: "尚未完成登录，无法重新连接本机" }
      return
    }
    await this.connect(previous.serverUrl, previous.identity)
  }

  async shutdown(): Promise<void> {
    this.requestGeneration += 1
    this.lastIdentity = null
    await this.stop()
  }

  private async spawnManaged(serverUrl: string, identity: MachineIdentity, generation: number): Promise<void> {
    if (generation !== this.requestGeneration) {
      return
    }
    if (!identity.daemonKey || !identity.userId) {
      this.status = { state: "failed", pid: null, detail: "未取得本机连接凭据" }
      return
    }
    const bin = daemonBinary()
    const automation = agentDesktopBinary()
    if (!bin) {
      this.status = { state: "failed", pid: null, detail: "未找到 daemon 二进制" }
      return
    }
    if (this.child && !this.child.killed) {
      return
    }
    const cwd = join(app.getPath("userData"), "daemon")
    mkdirSync(cwd, { recursive: true })

    this.status = { state: "connecting", pid: null }
    const env = { ...process.env }
    if (automation) {
      const directory = dirname(automation)
      const pathKey = Object.keys(env).find(key => process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH") ?? "PATH"
      const previousPath = env[pathKey]
      for (const key of Object.keys(env)) {
        if (key === "PATH" || process.platform === "win32" && key.toLowerCase() === "path") delete env[key]
      }
      env[pathKey] = [directory, previousPath].filter(Boolean).join(delimiter)
    }
    const child = spawn(
      bin,
      ["daemon", "connect", "--backend", serverUrl, "--key", identity.daemonKey, "--managed", "--managed-parent-pid", String(process.pid)],
      {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    this.child = child
    this.status = { state: "connecting", pid: child.pid ?? null }
    let failureDetail: string | undefined
    let pendingLine = ""
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.child !== child) return
      pendingLine += String(chunk)
      const lines = pendingLine.split(/\r?\n/)
      pendingLine = lines.pop()!.slice(-4096)
      for (const line of lines) {
        if (line === "connected") this.status = { state: "connected", pid: child.pid ?? null }
        if (line.startsWith("connection error:")) this.status = { state: "connecting", pid: child.pid ?? null, detail: "连接已中断，正在自动重连" }
      }
      const text = String(chunk)
      if (text.includes("非托管 daemon") || text.includes("已有同服务器、同账号")) {
        failureDetail = "检测到已有独立启动的本机连接，未接管该进程；如需使用桌面托管，请先关闭独立连接。"
      }
    })

    child.on("error", () => {
      if (this.child === child) {
        this.child = null
        this.status = { state: "failed", pid: null, detail: "本机连接启动失败，请检查客户端安装或安全软件设置后重新连接。" }
      }
    })

    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = null
        if (code === 0) {
          this.status = { state: "idle", pid: null }
        } else {
          this.status = { state: "failed", pid: null, detail: failureDetail ?? `daemon 退出（code=${code ?? "?"}）` }
        }
      }
    })
  }

  private async stop(): Promise<void> {
    const child = this.child
    if (!child || child.killed) {
      const pid = child?.pid ?? null
      this.child = null
      if (pid !== null && this.status.pid === pid) {
        this.status = { state: "disconnected", pid: null }
      }
      return
    }
    this.child = null
    const pid = child.pid
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        child.kill()
        finish()
      }, 3000)
      child.once("exit", finish)
      child.kill()
    })
    if (this.child === null && this.status.pid === pid) {
      this.status = { state: "disconnected", pid: null }
    }
  }
}
