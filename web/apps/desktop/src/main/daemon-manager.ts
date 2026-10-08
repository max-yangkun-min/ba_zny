import { app } from "electron"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/**
 * 托管本机 daemon 的生命周期。
 *
 * 主进程是进程所有权、当前服务器和用户主动断开状态的唯一持有者。这里**前台启动**
 * 子进程（不带 -d），子进程归本进程拥有，完整退出时能可靠回收，不留孤儿。
 *
 * daemon 二进制随客户端安装包分发（子任务 4 打包），开发期指向仓库构建产物。
 */

export interface MachineIdentity {
  userId: string
  daemonKey: string
}

export interface MachineStatus {
  // 主进程只持进程级状态。「已连接」由 Web 侧结合服务端实例在线状态投影，
  // 不在主进程伪造——进程存在不等于已连接。
  state: "idle" | "connecting" | "disconnected" | "failed"
  pid: number | null
  detail?: string
}

function daemonBinary(): string | null {
  const candidates = [
    process.env.BLADE_DAEMON_BIN,
    join(process.resourcesPath ?? "", "daemon", "blade.exe"),
    join(app.getAppPath(), "..", "..", "..", "builtin", "clis", "blade-cli", "dist", "blade.exe"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0)
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

export class DaemonManager {
  private child: ChildProcess | null = null
  private status: MachineStatus = { state: "idle", pid: null }
  // 用户主动断开后，本次客户端运行期间保持断开，直到显式 reconnect()。
  // 每次身份/服务器变更都递增。旧的身份确认请求即使晚到，也不能重新拉起
  // 已经切换掉的 daemon。
  private requestGeneration = 0
  private manuallyDisconnected = false
  // 最近一次拉起所用的服务器与身份，供托盘「重新连接」复用。主进程不持有用户
  // token，无法自己重新取 key，只能复用 Web 上次确认身份时传进来的这份。
  private lastIdentity: { serverUrl: string; identity: MachineIdentity } | null = null

  getStatus(): MachineStatus {
    return this.status
  }

  /**
   * 身份确认后自动连接本机。用户主动断开过则**不**自动重连——R2.4：主动断开
   * 不被页面刷新或重复身份事件立即重新连接，保持断开直到用户显式 reconnect。
   */
  async connect(serverUrl: string, identity: MachineIdentity): Promise<void> {
    const generation = ++this.requestGeneration
    // 身份/服务器切换可能与 logout 的异步回收重叠。旧进程仍在时不能简单 return，
    // 否则新身份会错过启动；同一身份的重复确认才保持现有实例不动。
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

  /**
   * 身份变化（退出账号 / 凭据失效）：断开但不置「主动断开」——下次身份确认
   * 在没有主动断开时会自动重连。与主动断开是两回事：主动断开是「这台机器先别用」，退出只是
   * 「换身份」，换完要能自动接回去。
   */
  async disconnectForAuthChange(): Promise<void> {
    this.requestGeneration += 1
    this.lastIdentity = null
    await this.stop()
  }

  /** 用户从托盘主动断开：保留最近一次身份，供“重新连接”使用。 */
  async disconnectManually(): Promise<void> {
    this.manuallyDisconnected = true
    this.requestGeneration += 1
    await this.stop()
  }

  /** 托盘显式重新连接；没有经过身份确认的凭据时不启动任何进程。 */
  async reconnect(): Promise<void> {
    this.manuallyDisconnected = false
    const previous = this.lastIdentity
    if (!previous) {
      this.status = { state: "failed", pid: null, detail: "尚未完成登录，无法重新连接本机" }
      return
    }
    await this.connect(previous.serverUrl, previous.identity)
  }

  /** 完整退出 / 切换服务器前调用：回收 daemon；新身份/新服务器会重新自动连接。 */
  async shutdown(): Promise<void> {
    this.requestGeneration += 1
    this.lastIdentity = null
    await this.stop()
  }

  private async spawnManaged(serverUrl: string, identity: MachineIdentity, generation: number): Promise<void> {
    if (generation !== this.requestGeneration) {
      return
    }
    // 空的 daemonKey 说明 Web 侧还没拿到服务端签发的 key，绝不能带空 key 起 daemon——
    // 那会在服务端记出一个对不上身份的实例。这里明确报失败，而不是当作参数传下去。
    if (!identity.daemonKey || !identity.userId) {
      this.status = { state: "failed", pid: null, detail: "未取得本机连接凭据" }
      return
    }
    const bin = daemonBinary()
    if (!bin) {
      this.status = { state: "failed", pid: null, detail: "未找到 daemon 二进制" }
      return
    }
    if (this.child && !this.child.killed) {
      // 已存在受管进程：保持单一，不重复启动。
      return
    }
    // 工作目录用稳定的用户可写目录，不用安装目录/临时目录。
    const cwd = join(app.getPath("userData"), "daemon")
    mkdirSync(cwd, { recursive: true })

    this.status = { state: "connecting", pid: null }
    const child = spawn(
      bin,
      ["daemon", "connect", "--backend", serverUrl, "--key", identity.daemonKey, "--managed", "--managed-parent-pid", String(process.pid)],
      {
        cwd,
        // daemon 自己写日志到 .blade；不继承客户端 stdio，避免混进客户端输出。
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    this.child = child
    this.status = { state: "connecting", pid: child.pid ?? null }
    let failureDetail: string | undefined
    child.stderr?.on("data", (chunk: Buffer | string) => {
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
    // 先取掉引用再发信号：kill() 会同步派发 exit，exit 回调里重新把 this.child 设
    // 回 null，若我们此刻还留着 this.child 指向它，回调的 `this.child === child`
    // 守卫会失败，导致状态停在 connecting/断开后又被覆盖成 failed。这里先置空，
    // 让 exit 回调里的守卫失效、状态由我们在下面统一定。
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
    // stop() 是我们主动停的（断开/切服务器/退出），与 daemon 自身崩溃要分开：
    // 崩溃走 exit 回调进 failed，主动停统一落 disconnected。
    // 守卫必须同时确认「没有新进程顶上来」：等待旧进程退出的期间可能已经 connect 起
    // 了新 daemon，此时 this.child 已指向新进程、状态是新进程的 connecting，把它覆盖
    // 成 disconnected 会让「正在连接」凭空消失。只有旧进程仍是最后一次启动的那个才落
    // disconnected。
    if (this.child === null && this.status.pid === pid) {
      this.status = { state: "disconnected", pid: null }
    }
  }
}
