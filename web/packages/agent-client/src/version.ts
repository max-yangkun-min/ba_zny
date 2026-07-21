/**
 * SDK 与 Server 的版本握手。
 *
 * 本次 SDK 拆分是一次性破坏性升级：旧 agent-kit 与新 Server、新 SDK 与旧 Server
 * 都不能工作。握手的目的不是兼容，而是把「新旧组合失配」从难以理解的运行时异常
 * 变成一句明确的升级指引。
 *
 * 方向一（本文件）：SDK 在首次连接前查询 Server 版本，不匹配就拒绝连接。
 * 方向二（Server 侧）：Server 校验请求头 X-Blade-SDK，旧客户端收到结构化错误。
 */

/** 本 SDK 的名称与版本，随请求头与 Socket.IO 握手一并声明。 */
export const SDK_NAME = "agent-client"
export const SDK_VERSION = "2.0.0"

/** REST 请求与 Socket 握手中声明 SDK 身份的标头名。 */
export const SDK_HEADER = "X-Blade-SDK"

/** 新协议起始的 Server 版本；低于此版本的正式版 Server 只能配 agent-kit 1.1.0。 */
export const MIN_SERVER_VERSION = "1.1.1"

/** 旧 SDK 包名，用于给旧 Server 的使用者指路。 */
const LEGACY_SDK = "@blade-hq/agent-kit@1.1.0"

export interface ServerVersionInfo {
  /** Server 自身版本号，如 "1.1.1"。 */
  version: string
  /**
   * Server 要求的最低 SDK 版本。未来再出现协议不兼容时，Server 抬高本字段即可，
   * SDK 侧无需改判断逻辑——这是避免下一次破坏性升级再痛一遍的关键。
   */
  min_sdk?: string
}

export class VersionMismatchError extends Error {
  readonly serverVersion: string | null
  readonly sdkVersion: string
  readonly hint: string

  constructor(options: { serverVersion: string | null; hint: string }) {
    super(
      `SDK 与 Server 版本不匹配（SDK ${SDK_NAME}@${SDK_VERSION}，` +
        `Server ${options.serverVersion ?? "版本未知（不支持 /api/version）"}）：${options.hint}`,
    )
    this.name = "VersionMismatchError"
    this.serverVersion = options.serverVersion
    this.sdkVersion = SDK_VERSION
    this.hint = options.hint
  }
}

/**
 * 解析 `主.次.修订` 前缀，忽略预发布与构建元数据后缀。
 * 返回 null 表示无法解析（不参与比较，按预发布处理）。
 */
function parseCoreVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 预发布/开发版（如 1.1.1-dev.3、0.0.0+local）不参与拦截，避免卡住开发环境。 */
export function isPrerelease(version: string): boolean {
  const trimmed = version.trim()
  if (!parseCoreVersion(trimmed)) return true
  return /[-+]/.test(trimmed)
}

/** a < b 返回负数，相等返回 0，a > b 返回正数。无法解析时返回 0。 */
export function compareVersions(a: string, b: string): number {
  const left = parseCoreVersion(a)
  const right = parseCoreVersion(b)
  if (!left || !right) return 0
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i]
  }
  return 0
}

/**
 * 校验 Server 版本信息。不匹配抛 VersionMismatchError，匹配则正常返回。
 *
 * @param info Server /api/version 的响应；null 表示该接口不存在或不可达（旧 Server）。
 */
export function assertVersionCompatible(info: ServerVersionInfo | null): void {
  if (info === null) {
    throw new VersionMismatchError({
      serverVersion: null,
      hint:
        `该 Server 不提供 /api/version，说明版本低于 ${MIN_SERVER_VERSION}。` +
        `请改用 ${LEGACY_SDK} 接入，或把 Server 升级到 ${MIN_SERVER_VERSION} 及以上。`,
    })
  }

  // 预发布/开发版一律放行：本地 dev 构建的版本号不可靠，拦截只会挡住自己人。
  if (!isPrerelease(info.version) && compareVersions(info.version, MIN_SERVER_VERSION) < 0) {
    throw new VersionMismatchError({
      serverVersion: info.version,
      hint:
        `本 SDK 需要 Server ${MIN_SERVER_VERSION} 及以上。` +
        `请改用 ${LEGACY_SDK} 接入该 Server，或把 Server 升级到 ${MIN_SERVER_VERSION} 及以上。`,
    })
  }

  const minSdk = info.min_sdk
  if (minSdk && !isPrerelease(SDK_VERSION) && compareVersions(SDK_VERSION, minSdk) < 0) {
    throw new VersionMismatchError({
      serverVersion: info.version,
      hint: `该 Server 要求 SDK ${minSdk} 及以上，请把 ${SDK_NAME} 升级到 ${minSdk} 及以上。`,
    })
  }
}
