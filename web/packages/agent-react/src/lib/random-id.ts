/**
 * 生成随机标识。
 *
 * `crypto.randomUUID` 只在安全上下文（HTTPS 或 localhost）可用：部署成
 * `http://<host>:<port>` 时它是 undefined，直接调用会让调用方整个挂掉
 * （MCP App 卡片就是这么坏的）。`crypto.getRandomValues` 不受这条限制，
 * 这里用它拼出等价的 UUID v4，只有在完全没有 Web Crypto 的环境才退回
 * 时间戳 + 随机数——那只是为了不抛异常，不保证全局唯一性。
 */
export function randomId(): string {
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return webCrypto.randomUUID()
  }
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const bytes = webCrypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
