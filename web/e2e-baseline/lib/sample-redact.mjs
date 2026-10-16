
const PRIVATE_KEYS = new Set(["_ba_observed_monotonic_ns", "_provider_observed_monotonic_ns"])
export function keyWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
}

const SECRET_LAST_WORDS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "cookie",
  "cookies",
  "authorization",
  "credential",
  "credentials",
  "apikey",
  "jwt",
])
const SECRET_LAST_PAIRS = new Set(["api key", "private key", "access key", "secret key", "signing key"])

export function isSecretKey(key) {
  const words = keyWords(key)
  if (!words.length) return false
  if (SECRET_LAST_WORDS.has(words[words.length - 1])) return true
  return words.length >= 2 && SECRET_LAST_PAIRS.has(words.slice(-2).join(" "))
}

export const ACCOUNT_CONTEXT_KINDS = new Set(["memory", "skill-catalog", "skill-recommendations", "user-profile"])

export function accountContextPlaceholder(kind) {
  return `（录制样本已脱敏：${kind} 上下文正文与录制账号相关，已替换为占位文本）`
}

function memoryPreviewPlaceholder(id) {
  return id == null ? "（录制样本已脱敏：记忆摘要）" : `（录制样本已脱敏：记忆摘要 ${id}）`
}


const REDACTED = "<redacted>"

const COOKIE_HEADER = /\b((?:set-)?cookie)(\s*:\s*)([^\r\n"'`]+)/gi

const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi
const LOOKS_LIKE_CREDENTIAL = /[0-9._~+/=-]/

const KEY_VALUE =
  /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|((?:(?:Bearer|Basic)\s+)?[^\s"',;&()}\]<>]+))/g
const NOT_A_SECRET_VALUE = new Set(["", "null", "true", "false", "none", "undefined", REDACTED])

/**
 * (a) 逐个扫描键值形态。不是凭据名时只跳过名字本身、从值的开头继续扫：
 * 否则 `https://x/api?token=abc` 会被 `https:` 这一处不相关的匹配整段吞掉，里面的 token 漏掉。
 */
function redactKeyValues(text) {
  const pattern = new RegExp(KEY_VALUE.source, "g")
  let out = ""
  let copied = 0
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, quote, name, sep, doubleQuoted, singleQuoted, bare] = match
    const valueStart = match.index + quote.length * 2 + name.length + sep.length
    const value = doubleQuoted ?? singleQuoted ?? bare ?? ""
    const end = match.index + whole.length
    const isCall = bare !== undefined && text[end] === "("
    const schemeOnly = bare !== undefined && /^(bearer|basic)$/i.test(value)
    if (!isSecretKey(name) || isCall || schemeOnly || NOT_A_SECRET_VALUE.has(value.trim().toLowerCase())) {
      pattern.lastIndex = valueStart
      continue
    }
    const replaced =
      doubleQuoted !== undefined ? `"${REDACTED}"` : singleQuoted !== undefined ? `'${REDACTED}'` : REDACTED
    out += text.slice(copied, valueStart) + replaced
    copied = end
  }
  return out + text.slice(copied)
}

export function redactSecretsInText(text) {
  const withoutCookies = text.replace(COOKIE_HEADER, (match, name, sep, value) =>
    value.trim() === REDACTED ? match : `${name}${sep}${REDACTED}`,
  )
  return redactKeyValues(withoutCookies).replace(AUTH_SCHEME, (match, scheme, space, credential) =>
    LOOKS_LIKE_CREDENTIAL.test(credential) ? `${scheme}${space}${REDACTED}` : match,
  )
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * @param {{
 *   sessionId?: string, placeholderSessionId?: string,
 *   userId?: string | null, username?: string | null,
 *   hosts?: string[],
 * }} identity
 */
export function createSampleRedactor(identity = {}) {
  const rules = []
  if (identity.sessionId && identity.placeholderSessionId) {
    rules.push([new RegExp(escapeRegExp(identity.sessionId), "g"), identity.placeholderSessionId])
  }
  rules.push(
    [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "<redacted-jwt>"],
    [/sk-blade-v\d+-[A-Za-z0-9_-]+/g, "<redacted-api-key>"],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "user@example.com"],
    [/(\/Users|\/home)\/[^/\s"'\\]+/g, "/home/user"],
  )
  for (const host of new Set(identity.hosts ?? [])) {
    if (!host || LOOPBACK.has(host)) continue
    rules.push([new RegExp(`(https?://)${escapeRegExp(host)}(?![A-Za-z0-9.-])`, "g"), "$1backend.example"])
  }
  if (identity.userId) rules.push([new RegExp(escapeRegExp(identity.userId), "g"), "user-1"])
  if (identity.username && identity.username.length >= 3) {
    rules.push([new RegExp(`(^|[/\\\\])${escapeRegExp(identity.username)}(?=$|[/\\\\])`, "g"), "$1user"])
  }
  const text = (value) =>
    redactSecretsInText(rules.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), value))

  const replaceAccountContent = (out) => {
    const sourceKind = out.source && typeof out.source === "object" ? out.source.kind : undefined
    if (out.kind === "context" && ACCOUNT_CONTEXT_KINDS.has(sourceKind) && out.message && typeof out.message === "object") {
      if (typeof out.message.content === "string") {
        out.message = { ...out.message, content: accountContextPlaceholder(sourceKind) }
      }
    }
    if (out.kind === "context" && ACCOUNT_CONTEXT_KINDS.has(out.context_kind) && typeof out.context_content === "string") {
      out.context_content = accountContextPlaceholder(out.context_kind)
    }
    if (Array.isArray(out.memory_refs)) {
      out.memory_refs = out.memory_refs.map((ref) =>
        ref && typeof ref === "object" && typeof ref.content_preview === "string"
          ? { ...ref, content_preview: memoryPreviewPlaceholder(ref.id) }
          : ref,
      )
    }
    return out
  }

  const redact = (value) => {
    if (typeof value === "string") return text(value)
    if (Array.isArray(value)) return value.map(redact)
    if (value && typeof value === "object") {
      const out = {}
      for (const [key, inner] of Object.entries(value)) {
        if (PRIVATE_KEYS.has(key)) continue
        if (isSecretKey(key) && inner !== null && inner !== undefined) {
          out[key] = "<redacted>"
          continue
        }
        out[key] = redact(inner)
      }
      return replaceAccountContent(out)
    }
    return value
  }
  return redact
}
