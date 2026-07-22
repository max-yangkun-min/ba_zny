/** Socket.IO 握手使用的 SDK 身份。Server 只校验 1.1.1 这次破坏性变更。 */

declare const __BLADE_SDK_VERSION__: string | undefined

/**
 * 本 SDK 的 npm 包版本，随 Socket.IO 握手一并声明。
 * Release 构建由 Git Tag 注入；本地开发回退到当前源码版本。
 */
export const SDK_NAME = "agent-client"
export const SDK_VERSION =
  typeof __BLADE_SDK_VERSION__ === "string" ? __BLADE_SDK_VERSION__ : "1.1.1"
