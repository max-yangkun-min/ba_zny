// 请求对比表：状态码分布、查询参数组合变化也要被列出。运行：pnpm test:unit
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { compareReports, diffGroup, diffWebSocket, groupRequests, NO_QUERY } from "../lib/report.mjs"

const baselinePath = new URL("../../../docs/specs/260924-frontend-refactor/baseline/requests-baseline.json", import.meta.url)
const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))

/** 在基线副本上改一个接口的记录，其余不动。 */
function withGroup(scenario, key, change) {
  const after = structuredClone(baseline)
  const group = after.scenarios[scenario].groups.find((g) => g.key === key)
  assert.ok(group, `基线 ${scenario} 里应有 ${key}`)
  change(group)
  return after
}

function section(markdown, scenario) {
  const start = markdown.indexOf(`## ${scenario} `)
  const next = markdown.indexOf("\n## ", start + 1)
  return markdown.slice(start, next === -1 ? undefined : next)
}

test("同一份报告对比：没有任何变化行", () => {
  const md = compareReports(baseline, baseline)
  for (const id of Object.keys(baseline.scenarios)) {
    assert.match(section(md, id), /都无变化/)
  }
})

test("次数与字节不变、状态码分布变化：保留该行并写出分布", () => {
  const after = withGroup("S1", "GET /api/auth/me", (g) => {
    assert.equal(g.count, 1)
    g.statuses = { 401: 1 }
  })
  const md = section(compareReports(baseline, after), "S1")
  assert.match(md, /`GET \/api\/auth\/me`/)
  assert.match(md, /状态码 200×1 → 401×1/)
})

test("次数与字节不变、查询参数组合变化：保留该行并写出增减", () => {
  const after = withGroup("S1", "GET /api/sessions", (g) => {
    g.queryKeys = [...g.queryKeys.filter((k) => k !== "limit&offset&template_id_prefix"), "cursor&limit"]
  })
  const md = section(compareReports(baseline, after), "S1")
  assert.match(md, /`GET \/api\/sessions`/)
  assert.match(md, /查询参数组合 \+cursor&limit −limit&offset&template_id_prefix/)
})

test("时序字段默认不算变化，--all 时才展示", () => {
  const before = { key: "GET /x", category: "api", count: 1, bytes: 10, firstMs: 1, lastMs: 1, statuses: { 200: 1 }, queryKeys: [] }
  const after = { ...before, firstMs: 900, lastMs: 900 }
  assert.equal(diffGroup(before, after).changed, false)
  const withTiming = diffGroup(before, after, { includeTiming: true })
  assert.equal(withTiming.changed, true)
  assert.equal(withTiming.notes.length, 2)
})

test("以后新增的记录字段自动参与比较", () => {
  const before = { key: "GET /x", count: 1, bytes: 10, statuses: { 200: 1 }, queryKeys: [], cacheHits: 0 }
  const after = { ...before, cacheHits: 1 }
  assert.deepEqual(diffGroup(before, after), { changed: true, notes: ["cacheHits 0 → 1"] })
})

test("集合与对象按内容比较，不受顺序影响", () => {
  const before = { key: "GET /x", count: 2, bytes: 10, statuses: { 200: 1, 304: 1 }, queryKeys: ["a", "b"] }
  const after = { ...before, statuses: { 304: 1, 200: 1 }, queryKeys: ["b", "a"] }
  assert.equal(diffGroup(before, after).changed, false)
})

// ---------------------------------------------------------------------------
// 无参调用（NO_QUERY）

test("groupRequests 把不带参数的调用记成 (无)", () => {
  const origin = "http://localhost:4173"
  const record = (url) => ({ method: "GET", url: `${origin}${url}`, resourceType: "fetch", status: 200, bytes: 1, startMs: 0 })
  const { groups } = groupRequests([record("/api/sessions"), record("/api/sessions?limit=20")], origin)
  assert.deepEqual([...groups[0].queryKeys].sort(), [NO_QUERY, "limit"].sort())
})

/** 两份都标记了 recordsNoQuery 的报告（新录制的格式）。 */
function withNoQuerySource(report) {
  const copy = structuredClone(report)
  for (const scenario of Object.values(copy.scenarios)) {
    scenario.source = { ...scenario.source, recordsNoQuery: true }
  }
  return copy
}

test("带参与不带参混用、去掉不带参的调用：两份都记录无参调用时被列出", () => {
  const before = withNoQuerySource(baseline)
  const group = before.scenarios.S1.groups.find((g) => g.key === "GET /api/sessions")
  group.queryKeys = [NO_QUERY, ...group.queryKeys]
  const after = structuredClone(before)
  after.scenarios.S1.groups.find((g) => g.key === "GET /api/sessions").queryKeys = group.queryKeys.filter(
    (k) => k !== NO_QUERY,
  )
  const md = section(compareReports(before, after), "S1")
  assert.match(md, /`GET \/api\/sessions`/)
  assert.match(md, /查询参数组合 −\(无\)/)
})

test("和不记录无参调用的早期报告对比：(无) 不参与比较，并注明", () => {
  // 早期格式：场景来源没有 recordsNoQuery，queryKeys 里也没有 (无)
  const early = structuredClone(baseline)
  for (const scenario of Object.values(early.scenarios)) {
    scenario.source = { ...scenario.source, recordsNoQuery: undefined }
    for (const group of scenario.groups) group.queryKeys = group.queryKeys.filter((k) => k !== NO_QUERY)
  }
  const current = withNoQuerySource(baseline)
  const md = section(compareReports(early, current), "S1")
  assert.match(md, /只比较带参数的查询组合/)
  assert.match(md, /都无变化/)
})

// ---------------------------------------------------------------------------
// WebSocket 一侧

/** 在基线副本上改 S4 的 websocket 统计。 */
function withWebSocket(change) {
  const after = structuredClone(baseline)
  change(after.scenarios.S4.websocket)
  return after
}

test("事件被替换但收帧总数不变：列出两个事件各自的次数变化", () => {
  const after = withWebSocket((ws) => {
    ws.events["turn:events"].count -= 2
    ws.events["turn:timing"].count += 2
  })
  assert.equal(after.scenarios.S4.websocket.framesReceived, baseline.scenarios.S4.websocket.framesReceived)
  const md = section(compareReports(baseline, after), "S4")
  const turnEvents = baseline.scenarios.S4.websocket.events["turn:events"].count
  const turnTiming = baseline.scenarios.S4.websocket.events["turn:timing"].count
  assert.match(md, new RegExp(`收 turn:events ${turnEvents}→${turnEvents - 2}`))
  assert.match(md, new RegExp(`收 turn:timing ${turnTiming}→${turnTiming + 2}`))
  assert.doesNotMatch(md, /- 收帧 /)
})

test("发送事件变化：列出发送事件的次数", () => {
  const after = withWebSocket((ws) => {
    ws.sentEvents["chat:send"].count += 1
    ws.sentEvents["chat:queue:list"].count -= 1
  })
  const md = section(compareReports(baseline, after), "S4")
  assert.match(md, /发 chat:send 1→2/)
  assert.match(md, /发 chat:queue:list 1→0/)
})

test("负载大小变化、帧数不变：列出总字节与事件字节", () => {
  const after = withWebSocket((ws) => {
    ws.bytesReceived -= 30_000
    ws.events["turn:events"].bytes -= 30_000
  })
  const md = section(compareReports(baseline, after), "S4")
  assert.match(md, /收字节 \S+ \S+→\S+ \S+/)
  assert.match(md, /收 turn:events 字节 /)
})

test("新出现和消失的事件、以及以后新增的统计字段都会列出", () => {
  const before = { framesReceived: 1, events: { a: { count: 1, bytes: 5 } }, sentEvents: {} }
  const after = { framesReceived: 1, events: { b: { count: 1, bytes: 5 } }, sentEvents: {}, reconnects: 1 }
  assert.deepEqual(diffWebSocket(before, after), [
    "收 a 1→0",
    "收 a 字节 5 B→0 B",
    "收 b 0→1",
    "收 b 字节 0 B→5 B",
    "reconnects null→1",
  ])
})

test("缺字段按 0 / 空处理，不抛错", () => {
  assert.deepEqual(diffWebSocket(undefined, { framesReceived: 0 }), [])
  assert.deepEqual(diffWebSocket({ events: {} }, {}), [])
})
