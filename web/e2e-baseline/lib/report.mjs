// 请求基线的纯函数部分：路径归一化、分组、Markdown 汇总与对比。
// 写成 .mjs 是为了让 Playwright 用例和 scripts/ 下的 node 脚本共用同一份逻辑。

/** @typedef {"api" | "socketio" | "document" | "static" | "external" | "other"} Category */

const SESSION_ID = /^\d{4}-\d{4}-\d{4}-[a-z0-9]{8}$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC = /^\d+$/
const HEX = /^[0-9a-f]{12,}$/i
// 长随机串（token、短链 id 等）：够长且同时含字母和数字
const OPAQUE = /^(?=.*\d)(?=.*[a-z])[a-z0-9_-]{20,}$/i
// 构建产物文件名里的内容哈希（Vite 默认 8 位）：index-B3kd9_aZ.js → index-[hash].js
const ASSET_HASH = /[-.]([A-Za-z0-9_-]{8})(\.[a-z0-9]+)$/

export function normalizeSegment(segment) {
  let decoded = segment
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    // 保留原样
  }
  if (SESSION_ID.test(decoded) || UUID.test(decoded) || NUMERIC.test(decoded)) return ":id"
  if (HEX.test(decoded) || OPAQUE.test(decoded)) return ":id"
  return segment
}

export function normalizePath(pathname) {
  return pathname
    .split("/")
    .map((segment) => (segment ? normalizeSegment(segment) : segment))
    .join("/")
}

function normalizeAssetPath(pathname) {
  return pathname.replace(ASSET_HASH, (match, hash, ext) =>
    /\d/.test(hash) || /[A-Z]/.test(hash) ? `${match[0]}[hash]${ext}` : match,
  )
}

/**
 * 把一个请求归到「类别 + 方法 + 路径模板」。
 * socket.io 的 HTTP 请求按握手 / 长轮询 / 发送单独分类，不和业务接口混在一起。
 */
export function classifyRequest({ method, url, resourceType, baseOrigin }) {
  const parsed = new URL(url)
  const queryKeys = [...new Set([...parsed.searchParams.keys()])].sort()
  if (parsed.origin !== baseOrigin) {
    return {
      category: "external",
      key: `${method} ${parsed.origin}${normalizePath(parsed.pathname)}`,
      queryKeys,
    }
  }
  const path = parsed.pathname
  if (path.startsWith("/socket.io/")) {
    const transport = parsed.searchParams.get("transport") ?? "?"
    const hasSid = parsed.searchParams.has("sid")
    let kind = "handshake"
    if (hasSid) kind = method === "POST" ? "send" : "poll"
    return { category: "socketio", key: `${method} /socket.io/ [${transport} ${kind}]`, queryKeys }
  }
  if (path.startsWith("/api/") || path === "/config.json") {
    return { category: "api", key: `${method} ${normalizePath(path)}`, queryKeys }
  }
  if (resourceType === "document") {
    return { category: "document", key: `${method} ${normalizePath(path)}`, queryKeys }
  }
  if (["script", "stylesheet", "font", "image", "media", "manifest"].includes(resourceType)) {
    return { category: "static", key: `${method} ${normalizeAssetPath(path)}`, queryKeys }
  }
  return { category: "other", key: `${method} ${normalizeAssetPath(normalizePath(path))}`, queryKeys }
}

/**
 * 不带查询参数的调用在 queryKeys 里记成这个标记：带参与不带参混用的接口，
 * 去掉不带参的那种调用时对比才能看出来。
 */
export const NO_QUERY = "(无)"

/**
 * 把原始请求记录聚合成场景结果。
 * @param {Array<{method:string,url:string,resourceType:string,status:number|null,bytes:number|null,startMs:number,failed?:string|null,pending?:boolean}>} records
 */
export function groupRequests(records, baseOrigin) {
  const groups = new Map()
  const byCategory = {}
  for (const record of records) {
    const { category, key, queryKeys } = classifyRequest({ ...record, baseOrigin })
    const cat = byCategory[category] ?? { count: 0, bytes: 0 }
    byCategory[category] = cat
    cat.count += 1
    cat.bytes += record.bytes ?? 0
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        category,
        count: 0,
        bytes: 0,
        firstMs: record.startMs,
        lastMs: record.startMs,
        statuses: {},
        queryKeys: [],
      }
      groups.set(key, group)
    }
    group.count += 1
    group.bytes += record.bytes ?? 0
    group.firstMs = Math.min(group.firstMs, record.startMs)
    group.lastMs = Math.max(group.lastMs, record.startMs)
    const status = record.failed ? "failed" : record.pending ? "pending" : String(record.status)
    group.statuses[status] = (group.statuses[status] ?? 0) + 1
    const qk = queryKeys.length ? queryKeys.join("&") : NO_QUERY
    if (!group.queryKeys.includes(qk)) group.queryKeys.push(qk)
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.count - a.count || b.bytes - a.bytes || a.key.localeCompare(b.key),
  )
  const totals = {
    requests: records.length,
    bytes: records.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
    byCategory,
  }
  return { totals, groups: sorted }
}

// ---------------------------------------------------------------------------
// Markdown

export function formatBytes(bytes) {
  if (bytes == null) return "-"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function formatMs(ms) {
  if (ms == null) return "-"
  return `${(ms / 1000).toFixed(1)}s`
}

function escapeCell(text) {
  return String(text).replace(/\|/g, "\\|")
}

const CATEGORY_ORDER = ["api", "socketio", "document", "static", "external", "other"]
const CATEGORY_LABEL = {
  api: "业务接口 /api",
  socketio: "socket.io HTTP（握手/轮询）",
  document: "页面文档",
  static: "静态资源",
  external: "外部域名",
  other: "其他",
}

// ---------------------------------------------------------------------------
// 场景来源
//
// 过滤重跑（例如只跑 S1–S3）会读回旧 JSON、只替换选中的场景，所以来源必须跟着场景走：
// 每个场景自带 source（前端 commit、生成时间、后端版本、公开配置状态），顶层 meta.lastRun
// 只说明「最后一次写这个文件的运行」跑了哪些场景。

/** 场景来源；兼容早期格式（来源只写在顶层 meta，场景上只有 backendVersion）。 */
export function scenarioSource(report, id) {
  const scenario = report.scenarios[id]
  if (!scenario) return null
  if (scenario.source) return scenario.source
  return {
    frontendCommit: report.meta.commit ?? null,
    generatedAt: report.meta.generatedAt ?? null,
    backendVersion: scenario.backendVersion ?? report.meta.backendVersion ?? null,
    configPublicStatus: scenario.configPublicStatus ?? null,
    note: "旧格式文件：来源取自顶层字段，可能不属于这个场景",
  }
}

/** 这个场景是不是最后一次写文件的那次运行产出的。 */
export function fromLastRun(report, id) {
  const scenarios = report.meta.lastRun?.scenarios
  return Array.isArray(scenarios) ? scenarios.includes(id) : null
}

function sourceLabel(source) {
  if (!source) return "-"
  const status = source.configPublicStatus ? `，config/public ${source.configPublicStatus}` : ""
  return `\`${source.frontendCommit ?? "?"}\` @ 后端 \`${source.backendVersion ?? "?"}\`${status}`
}

function scenarioMarkdown(id, scenario, report) {
  const lines = []
  lines.push(`## ${id} ${scenario.title}`)
  lines.push("")
  if (scenario.description) {
    lines.push(scenario.description)
    lines.push("")
  }
  lines.push(
    `记录时长 ${formatMs(scenario.durationMs)}，共 ${scenario.totals.requests} 个 HTTP 请求，响应 ${formatBytes(scenario.totals.bytes)}。`,
  )
  lines.push("")
  const source = scenarioSource(report, id)
  lines.push(
    `来源：前端 ${sourceLabel(source)}；生成时间 ${source?.generatedAt ?? "未知"}${source?.note ? `（${source.note}）` : ""}。`,
  )
  lines.push("")
  lines.push("| 类别 | 请求数 | 响应字节 |")
  lines.push("| --- | ---: | ---: |")
  for (const category of CATEGORY_ORDER) {
    const entry = scenario.totals.byCategory[category]
    if (!entry) continue
    lines.push(`| ${CATEGORY_LABEL[category]} | ${entry.count} | ${formatBytes(entry.bytes)} |`)
  }
  const ws = scenario.websocket
  if (ws) {
    lines.push(
      `| WebSocket 帧（窗口内新建 ${ws.connections} 条连接） | 收 ${ws.framesReceived} / 发 ${ws.framesSent} | 收 ${formatBytes(ws.bytesReceived)} / 发 ${formatBytes(ws.bytesSent)} |`,
    )
  }
  lines.push("")

  const apiGroups = scenario.groups.filter((g) => g.category !== "static")
  if (apiGroups.length) {
    lines.push("| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |")
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- |")
    for (const g of apiGroups) {
      const statuses = Object.entries(g.statuses)
        .map(([s, n]) => `${s}×${n}`)
        .join(" ")
      lines.push(
        `| \`${escapeCell(g.key)}\` | ${g.category} | ${g.count} | ${formatBytes(g.bytes)} | ${formatMs(g.firstMs)} | ${formatMs(g.lastMs)} | ${statuses} |`,
      )
    }
    lines.push("")
  }

  const staticGroups = scenario.groups.filter((g) => g.category === "static")
  if (staticGroups.length) {
    const top = [...staticGroups].sort((a, b) => b.bytes - a.bytes).slice(0, 10)
    lines.push(`<details><summary>静态资源 ${staticGroups.length} 个（按体积前 10）</summary>`)
    lines.push("")
    lines.push("| 资源 | 次数 | 响应字节 |")
    lines.push("| --- | ---: | ---: |")
    for (const g of top) {
      lines.push(`| \`${escapeCell(g.key)}\` | ${g.count} | ${formatBytes(g.bytes)} |`)
    }
    lines.push("")
    lines.push("</details>")
    lines.push("")
  }

  if (ws && Object.keys(ws.events).length) {
    lines.push("| socket.io 事件（服务端→客户端） | 次数 | 字节 |")
    lines.push("| --- | ---: | ---: |")
    const events = Object.entries(ws.events).sort((a, b) => b[1].count - a[1].count)
    for (const [name, entry] of events) {
      lines.push(`| \`${escapeCell(name)}\` | ${entry.count} | ${formatBytes(entry.bytes)} |`)
    }
    lines.push("")
    if (ws.sentEvents && Object.keys(ws.sentEvents).length) {
      lines.push("| socket.io 事件（客户端→服务端） | 次数 |")
      lines.push("| --- | ---: |")
      for (const [name, entry] of Object.entries(ws.sentEvents).sort((a, b) => b[1].count - a[1].count)) {
        lines.push(`| \`${escapeCell(name)}\` | ${entry.count} |`)
      }
      lines.push("")
    }
  }

  if (scenario.idleTimeouts?.length) {
    lines.push("**等待静默超时**（下列请求在等待上限到达时仍未结束，统计可能缺这部分响应）：")
    lines.push("")
    for (const entry of scenario.idleTimeouts) {
      lines.push(`- @ ${formatMs(entry.atMs)}：${entry.requests.map((r) => `\`${escapeCell(r)}\``).join("、")}`)
    }
    lines.push("")
  }
  if (scenario.unfinished?.length) {
    lines.push(
      `**记录结束时仍未完成的请求**（状态记为 pending，字节未计入）：${scenario.unfinished.map((r) => `\`${escapeCell(r)}\``).join("、")}`,
    )
    lines.push("")
  }

  if (scenario.marks?.length) {
    lines.push(
      `时间标记：${scenario.marks.map((m) => `${m.name} @ ${formatMs(m.atMs)}`).join("；")}`,
    )
    lines.push("")
  }
  return lines.join("\n")
}

export function reportMarkdown(report) {
  const lines = []
  lines.push(`# 请求基线：${report.meta.label}`)
  lines.push("")
  lines.push(
    "- 各场景的来源（前端 commit、后端版本、生成时间）见下表；过滤重跑只会替换被选中的场景，其余场景保留原来的来源。",
  )
  lines.push(
    "- 分组规则：方法 + 路径模板（会话 ID、UUID、数字 ID、长随机串归一为 `:id`，查询参数不进分组键）。字节为响应体传输大小（压缩后）。",
  )
  lines.push("")
  lines.push("| 场景 | HTTP 请求 | 其中 /api | socket.io HTTP | 响应字节 | WS 收帧 | 来源 | 生成时间 | 最后一次运行产出 |")
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |")
  for (const [id, s] of Object.entries(report.scenarios).sort()) {
    const source = scenarioSource(report, id)
    const last = fromLastRun(report, id)
    lines.push(
      `| ${id} ${s.title} | ${s.totals.requests} | ${s.totals.byCategory.api?.count ?? 0} | ${s.totals.byCategory.socketio?.count ?? 0} | ${formatBytes(s.totals.bytes)} | ${s.websocket?.framesReceived ?? 0} | ${sourceLabel(source)} | ${source?.generatedAt ?? "-"} | ${last == null ? "-" : last ? "是" : "否（沿用之前运行）"} |`,
    )
  }
  lines.push("")
  for (const [id, s] of Object.entries(report.scenarios).sort()) {
    lines.push(scenarioMarkdown(id, s, report))
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// 对比

function signed(n) {
  return n > 0 ? `+${n}` : String(n)
}

const apiCount = (s) => (s ? (s.totals.byCategory.api?.count ?? 0) : null)
const wsFrames = (s) => (s ? (s.websocket?.framesReceived ?? 0) : null)

function signedBytes(n) {
  if (n === 0) return "0"
  return `${n > 0 ? "+" : "-"}${formatBytes(Math.abs(n))}`
}

/**
 * 分组记录里只随时序抖动、不代表行为的字段：默认不参与比较（每次运行都不同，参与了就等于不过滤），
 * `--all` 时才比较并展示。其余字段——包括以后在 groupRequests 里新增的——一律参与比较。
 */
const TIMING_FIELDS = new Set(["firstMs", "lastMs"])
/** 在表里有独立列的字段，不再重复写进「其他变化」。 */
const COLUMN_FIELDS = new Set(["count", "bytes"])

function formatStatuses(statuses) {
  const entries = Object.entries(statuses ?? {}).sort(([x], [y]) => x.localeCompare(y))
  return entries.length ? entries.map(([status, n]) => `${status}×${n}`).join(", ") : "无"
}

/** 比较用的规范形式：数组当集合（排序），对象按键排序，其余原样。 */
function canonicalValue(value) {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return JSON.stringify([...value].map(String).sort())
  if (value && typeof value === "object") {
    return JSON.stringify(Object.fromEntries(Object.entries(value).sort(([x], [y]) => x.localeCompare(y))))
  }
  return JSON.stringify(value)
}

function describeFieldChange(field, before, after) {
  if (field === "statuses") return `状态码 ${formatStatuses(before)} → ${formatStatuses(after)}`
  if (field === "queryKeys") {
    const b = new Set(before ?? [])
    const a = new Set(after ?? [])
    const added = [...a].filter((k) => !b.has(k)).map((k) => `+${k}`)
    const removed = [...b].filter((k) => !a.has(k)).map((k) => `−${k}`)
    return `查询参数组合 ${[...added, ...removed].join(" ")}`
  }
  if (TIMING_FIELDS.has(field)) return `${field} ${formatMs(before)} → ${formatMs(after)}`
  return `${field} ${JSON.stringify(before ?? null)} → ${JSON.stringify(after ?? null)}`
}

/** 早期报告不记录无参调用：和它对比时两边都去掉 NO_QUERY，只比带参数的组合。 */
function withoutNoQuery(group) {
  return group && Array.isArray(group.queryKeys)
    ? { ...group, queryKeys: group.queryKeys.filter((k) => k !== NO_QUERY) }
    : group
}

/** 这个场景的报告是否记录了无参调用（source.recordsNoQuery，新录制的场景都有）。 */
export function recordsNoQuery(report, id) {
  return scenarioSource(report, id)?.recordsNoQuery === true
}

/**
 * 同一接口前后两次分组记录的差异：逐字段比较 groupRequests 记下的全部字段。
 * 返回 { changed, notes }：changed 表示任一参与比较的字段不同，notes 是「其他变化」的说明。
 * `ignoreNoQuery`：有一边是不记录无参调用的早期报告时为 true。
 */
export function diffGroup(rawBefore, rawAfter, { includeTiming = false, ignoreNoQuery = false } = {}) {
  if (!rawBefore || !rawAfter) {
    return { changed: true, notes: [rawBefore ? "只在前一份出现" : "只在后一份出现"] }
  }
  const before = ignoreNoQuery ? withoutNoQuery(rawBefore) : rawBefore
  const after = ignoreNoQuery ? withoutNoQuery(rawAfter) : rawAfter
  const fields = new Set([...Object.keys(before), ...Object.keys(after)])
  fields.delete("key")
  let changed = false
  const notes = []
  for (const field of [...fields].sort()) {
    if (TIMING_FIELDS.has(field) && !includeTiming) continue
    if (canonicalValue(before[field]) === canonicalValue(after[field])) continue
    changed = true
    if (!COLUMN_FIELDS.has(field)) notes.push(describeFieldChange(field, before[field], after[field]))
  }
  return { changed, notes }
}

// ---------------------------------------------------------------------------
// WebSocket 一侧：同样逐字段比较录制器记下的全部字段

/** 录制器 websocket 统计里的数值字段及其展示方式。 */
const WS_NUMBER_FIELDS = {
  connections: { label: "新建连接", format: String },
  framesReceived: { label: "收帧", format: String },
  framesSent: { label: "发帧", format: String },
  bytesReceived: { label: "收字节", format: formatBytes },
  bytesSent: { label: "发字节", format: formatBytes },
}
/** 按 socket.io 事件名分桶的字段：{ 事件名: { count, bytes } }。 */
const WS_BUCKET_FIELDS = { events: "收", sentEvents: "发" }

function describeBucketChanges(direction, before = {}, after = {}) {
  const notes = []
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  for (const name of names) {
    const b = before[name] ?? { count: 0, bytes: 0 }
    const a = after[name] ?? { count: 0, bytes: 0 }
    if (b.count !== a.count) notes.push(`${direction} ${name} ${b.count}→${a.count}`)
    if (b.bytes !== a.bytes) notes.push(`${direction} ${name} 字节 ${formatBytes(b.bytes)}→${formatBytes(a.bytes)}`)
    // 分桶里以后新增的字段也参与比较
    for (const field of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (field === "count" || field === "bytes") continue
      if (canonicalValue(b[field]) !== canonicalValue(a[field])) {
        notes.push(`${direction} ${name} ${field} ${JSON.stringify(b[field] ?? null)}→${JSON.stringify(a[field] ?? null)}`)
      }
    }
  }
  return notes
}

/**
 * 两次 websocket 统计的差异：收/发帧数与字节、按事件名分桶的次数与字节、以及其余记录字段。
 * 帧总数相同但事件被替换、发送事件变化或负载大小变化时都会列出。缺少的字段按 0 / 空处理。
 */
export function diffWebSocket(before = {}, after = {}) {
  const notes = []
  const fields = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  for (const [field, { label, format }] of Object.entries(WS_NUMBER_FIELDS)) {
    fields.delete(field)
    const b = before?.[field] ?? 0
    const a = after?.[field] ?? 0
    if (b !== a) notes.push(`${label} ${format(b)}→${format(a)}`)
  }
  for (const [field, direction] of Object.entries(WS_BUCKET_FIELDS)) {
    fields.delete(field)
    notes.push(...describeBucketChanges(direction, before?.[field] ?? {}, after?.[field] ?? {}))
  }
  for (const field of [...fields].sort()) {
    if (canonicalValue(before?.[field]) !== canonicalValue(after?.[field])) {
      notes.push(`${field} ${JSON.stringify(before?.[field] ?? null)}→${JSON.stringify(after?.[field] ?? null)}`)
    }
  }
  return notes
}

/**
 * 两份报告的差异表：场景 × 接口，前 / 后 / 变化。
 * 默认列出非静态资源里任一记录字段（次数、字节、状态码分布、查询参数组合……，时序字段除外）
 * 有变化的接口；`all` 为 true 时列出全部接口，并把首次/末次时间也算进变化。
 * WebSocket 一侧逐字段比较（diffWebSocket），有变化时在场景下单独列出。
 * 每个场景按它自己的来源展示；前后后端版本不同的场景单独标出，那一行的差异不能只归因于前端。
 */
export function compareReports(before, after, { all = false } = {}) {
  const lines = []
  lines.push(`# 请求对比：${before.meta.label} → ${after.meta.label}`)
  lines.push("")
  lines.push("| 场景 | HTTP 请求（前→后） | /api（前→后） | 响应字节（前→后） | WS 收帧（前→后） | 来源（前 → 后） |")
  lines.push("| --- | ---: | ---: | ---: | ---: | --- |")
  const ids = [...new Set([...Object.keys(before.scenarios), ...Object.keys(after.scenarios)])].sort()
  for (const id of ids) {
    const b = before.scenarios[id]
    const a = after.scenarios[id]
    const cell = (x, y) => `${x ?? "-"} → ${y ?? "-"}${x != null && y != null ? ` (${signed(y - x)})` : ""}`
    const sb = scenarioSource(before, id)
    const sa = scenarioSource(after, id)
    const backendChanged = sb && sa && sb.backendVersion !== sa.backendVersion ? "（后端版本不同）" : ""
    lines.push(
      `| ${id} | ${cell(b?.totals.requests, a?.totals.requests)} | ${cell(apiCount(b), apiCount(a))} | ${formatBytes(b?.totals.bytes)} → ${formatBytes(a?.totals.bytes)} | ${cell(wsFrames(b), wsFrames(a))} | ${sourceLabel(sb)} → ${sourceLabel(sa)}${backendChanged} |`,
    )
  }
  lines.push("")
  for (const id of ids) {
    const b = before.scenarios[id]
    const a = after.scenarios[id]
    if (!a || !b) {
      lines.push(`## ${id} ${(a ?? b).title}`)
      lines.push("")
      lines.push(`只有${a ? "后" : "前"}一份报告包含这个场景，不做逐接口对比。`)
      lines.push("")
      continue
    }
    const keys = new Set([...b.groups, ...a.groups].map((g) => g.key))
    const ignoreNoQuery = !(recordsNoQuery(before, id) && recordsNoQuery(after, id))
    const rows = []
    for (const key of keys) {
      const gb = b?.groups.find((g) => g.key === key)
      const ga = a?.groups.find((g) => g.key === key)
      const category = (ga ?? gb).category
      if (!all && category === "static") continue
      const { changed, notes } = diffGroup(gb, ga, { includeTiming: all, ignoreNoQuery })
      if (!all && !changed) continue
      rows.push({ key, category, cb: gb?.count ?? 0, ca: ga?.count ?? 0, bb: gb?.bytes ?? 0, ba: ga?.bytes ?? 0, notes })
    }
    rows.sort(
      (x, y) =>
        Math.abs(y.ca - y.cb) - Math.abs(x.ca - x.cb) ||
        Math.abs(y.ba - y.bb) - Math.abs(x.ba - x.bb) ||
        y.notes.length - x.notes.length ||
        x.key.localeCompare(y.key),
    )
    lines.push(`## ${id} ${(a ?? b).title}`)
    lines.push("")
    if (ignoreNoQuery) {
      lines.push(`有一份报告不记录无参调用（\`${NO_QUERY}\`），这个场景只比较带参数的查询组合。`)
      lines.push("")
    }
    const wsNotes = diffWebSocket(b.websocket, a.websocket)
    if (!rows.length && !wsNotes.length) {
      lines.push("非静态资源的接口记录（次数、字节、状态码、查询参数等）与 WebSocket 统计都无变化。")
      lines.push("")
      continue
    }
    if (rows.length) {
      lines.push("| 接口 | 类别 | 前 | 后 | 变化 | 字节前 | 字节后 | 字节变化 | 其他变化 |")
      lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |")
      for (const r of rows) {
        lines.push(
          `| \`${escapeCell(r.key)}\` | ${r.category} | ${r.cb} | ${r.ca} | ${signed(r.ca - r.cb)} | ${formatBytes(r.bb)} | ${formatBytes(r.ba)} | ${signedBytes(r.ba - r.bb)} | ${escapeCell(r.notes.join("；")) || "-"} |`,
        )
      }
      lines.push("")
    } else {
      lines.push("非静态资源的接口记录都无变化。")
      lines.push("")
    }
    if (wsNotes.length) {
      lines.push("WebSocket 变化：")
      lines.push("")
      for (const note of wsNotes) lines.push(`- ${escapeCell(note)}`)
      lines.push("")
    } else {
      lines.push("WebSocket 统计无变化。")
      lines.push("")
    }
  }
  return lines.join("\n")
}
