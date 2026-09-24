// 录制样本脱敏。写成 .mjs 是为了让 S4 录制（lib/sample.ts）和 scripts/redact-sample.mjs
// （对已有样本重新脱敏）共用同一份规则。
//
// 同一个值在 socket 帧和 REST 快照里必须替换成同一个结果，否则会给一致性夹具制造假差异。
// 所以这里只做「输入确定、输出确定」的替换：结构上按字段认出要换的正文，字符串上按规则换标识。

const PRIVATE_KEYS = new Set(["_ba_observed_monotonic_ns", "_provider_observed_monotonic_ns"])
/**
 * 字段名拆成小写词序列：驼峰、全大写缩写与 `_` `-` `.` 空格都当分隔。
 * accessToken → [access, token]；X-API-Key → [x, api, key]；OAuthRefreshTOKEN → [o, auth, refresh, token]
 */
export function keyWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
}

// 最后一个词是这些时算凭据。token 只认单数：input_tokens、maxTokens 是用量；
// tokenCount、tokenizer 的最后一个词不是 token，天然不命中。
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
// 最后两个词组合起来才是凭据的：api key、private key 等（单独的 key 太宽，id、map 键都叫 key）
const SECRET_LAST_PAIRS = new Set(["api key", "private key", "access key", "secret key", "signing key"])

/** 字段名是否表示凭据：看归一化后的最后一个词，或最后两个词的组合。 */
export function isSecretKey(key) {
  const words = keyWords(key)
  if (!words.length) return false
  if (SECRET_LAST_WORDS.has(words[words.length - 1])) return true
  return words.length >= 2 && SECRET_LAST_PAIRS.has(words.slice(-2).join(" "))
}

/**
 * 与录制账号相关的上下文贡献：用户记忆、技能目录与技能推荐（账号装了哪些技能）、用户偏好。
 * 这些贡献的正文整段换成固定占位，保留条目本身和其余字段（id、kind、顺序、revision、标题），
 * 物化和渲染看到的结构不变。
 */
export const ACCOUNT_CONTEXT_KINDS = new Set(["memory", "skill-catalog", "skill-recommendations", "user-profile"])

export function accountContextPlaceholder(kind) {
  return `（录制样本已脱敏：${kind} 上下文正文与录制账号相关，已替换为占位文本）`
}

function memoryPreviewPlaceholder(id) {
  return id == null ? "（录制样本已脱敏：记忆摘要）" : `（录制样本已脱敏：记忆摘要 ${id}）`
}

// ---------------------------------------------------------------------------
// 字符串里的凭据：模型正文、工具参数与结果是任意文本，可能写进 `Authorization: Bearer …`、
// `OPENAI_API_KEY=…`、`Cookie: …` 这类内容。名字判定复用 isSecretKey，只替换值，保留名字和分隔符。

const REDACTED = "<redacted>"

// (c) Cookie / Set-Cookie 头：值里有 `; ` 和空格，整段换掉（到行尾或引号为止）
const COOKIE_HEADER = /\b((?:set-)?cookie)(\s*:\s*)([^\r\n"'`]+)/gi

// (b) 认证方案后的凭据，不论前面是什么。凭据要像凭据：至少 8 个字符，且含数字或 `._~+/=-`，
// 这样「Basic information」「bearer of」之类的普通英文不会被当成凭据
const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi
const LOOKS_LIKE_CREDENTIAL = /[0-9._~+/=-]/

// (a) 键值形态：NAME=value、NAME: value、"NAME": "value"、NAME='value'。
// NAME 前后不能紧挨标识符字符（整词匹配）；未加引号的值到空白或 `"',;&()}]<>` 为止，
// 冒号分隔时允许值前带认证方案（Authorization: Bearer xxx 整体替换）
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
    // 未加引号且紧跟 `(` 的是函数调用（const token = getToken()），不是凭据值
    const isCall = bare !== undefined && text[end] === "("
    // 只有认证方案、后面是占位（Authorization: Bearer <token>）：没有凭据可抹，交给 (b) 判断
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

/** 替换字符串里的凭据值（三类形态），不认识的内容原样保留。 */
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
 *   hosts?: string[],  // 录制用到的前端 / 登录地址的主机名；任意端口一律换成 backend.example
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
    // 主机名后面不能紧跟主机名字符，避免把 boxer.example 之类误换
    rules.push([new RegExp(`(https?://)${escapeRegExp(host)}(?![A-Za-z0-9.-])`, "g"), "$1backend.example"])
  }
  if (identity.userId) rules.push([new RegExp(escapeRegExp(identity.userId), "g"), "user-1"])
  if (identity.username && identity.username.length >= 3) {
    rules.push([new RegExp(`(^|[/\\\\])${escapeRegExp(identity.username)}(?=$|[/\\\\])`, "g"), "$1user"])
  }
  const text = (value) =>
    redactSecretsInText(rules.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), value))

  /** 结构替换：两个通道里账号相关正文所在的字段。 */
  const replaceAccountContent = (out) => {
    // socket：context:entry 的 entry = { kind: "context", source: { kind }, message: { content } }
    const sourceKind = out.source && typeof out.source === "object" ? out.source.kind : undefined
    if (out.kind === "context" && ACCOUNT_CONTEXT_KINDS.has(sourceKind) && out.message && typeof out.message === "object") {
      if (typeof out.message.content === "string") {
        out.message = { ...out.message, content: accountContextPlaceholder(sourceKind) }
      }
    }
    // REST：/turns 的 context 回合 = { kind: "context", context_kind, context_content }
    if (out.kind === "context" && ACCOUNT_CONTEXT_KINDS.has(out.context_kind) && typeof out.context_content === "string") {
      out.context_content = accountContextPlaceholder(out.context_kind)
    }
    // 两个通道都有：memory:inject:done 的 payload 与 REST 回合上的 memory_refs[].content_preview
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
        // 凭据类字段名一律抹掉取值，不看值的形状：Bearer 头、多段 cookie 都含空格，
        // 按长度或空白判断会漏掉不透明凭据。保留键名让两个通道的结构一致。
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
