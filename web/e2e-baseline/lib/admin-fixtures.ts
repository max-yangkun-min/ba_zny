import type { Page } from "@playwright/test"
import { FROZEN_NOW } from "./stabilize"

/**
 * 管理员页面（运营中心、LLM 观测、会话控制台）截图用的冻结数据。
 *
 * 这些页面展示的是全平台的实时统计和所有用户的会话，换哪个管理员账号看都一样，
 * 所以不靠合成账号，而是把统计接口的响应换成这里的固定合成数据：数字、时间、会话都不随后端变化，
 * 页面结构（卡片、图表、列表）又能完整画出来。只替换统计接口，登录、权限、页面框架仍走真实后端。
 * 接口字段变了要同步改这里，否则截图会跟着变。
 */

const NOW = FROZEN_NOW.getTime()
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

const overview = {
  generated_at: iso(NOW),
  tz: "Asia/Shanghai",
  data_delay_s: 0,
  cache: { hit: false, age_s: 0 },
  degraded: false,
  unavailable: [],
  data: {
    range: "7d",
    period: { from: iso(NOW - 7 * 24 * HOUR), to: iso(NOW) },
    sessions_total: 1286,
    sessions_created: 214,
    sessions_created_today: 31,
    sessions_active: 6,
    sessions_completed: 187,
    sessions_failed: 3,
    sessions_interrupted: 9,
    llm_calls: 5120,
    llm_errors: 12,
    llm_error_rate: 12 / 5120,
    active_users: 18,
  },
  definitions: {},
}

/** 最近 24 小时（截止冻结时间）每小时一个点，数值按固定公式生成，形状有起伏又完全确定。 */
function cacheStats() {
  const timeseries = Array.from({ length: 24 }, (_, index) => {
    const requests = 40 + ((index * 37) % 90)
    const prompt = requests * 5200
    const cached = Math.round(prompt * (0.35 + ((index * 13) % 40) / 100))
    return {
      time: iso(NOW - (23 - index) * HOUR),
      total_requests: requests,
      total_prompt_tokens: prompt,
      total_completion_tokens: requests * 640,
      total_cached_tokens: cached,
      cache_hit_rate: Math.round((cached / prompt) * 1000) / 10,
    }
  })
  const sum = (key: "total_requests" | "total_prompt_tokens" | "total_completion_tokens" | "total_cached_tokens") =>
    timeseries.reduce((total, bucket) => total + bucket[key], 0)
  const prompt = sum("total_prompt_tokens")
  const cached = sum("total_cached_tokens")
  return {
    timeseries,
    summary: {
      total_requests: sum("total_requests"),
      total_prompt_tokens: prompt,
      total_completion_tokens: sum("total_completion_tokens"),
      total_cached_tokens: cached,
      cache_hit_rate: Math.round((cached / prompt) * 1000) / 10,
    },
  }
}

function metrics(turns: number, artifacts: number) {
  return {
    completed_turns: turns,
    artifact_files: artifacts,
    calls: 0,
    errors: 0,
    output_tokens: 0,
    usage_samples: 0,
    decode_tokens: 0,
    decode_duration_ms: 0,
    decode_samples: 0,
    tokens_per_second: null,
  }
}

const CONSOLE_USERS = [
  { id: "demo-user-1", username: "demo_finance", display_name: "财务示例用户" },
  { id: "demo-user-2", username: "demo_legal", display_name: "法务示例用户" },
]

/** 会话控制台卡片：全是非运行态（运行态会按秒刷新计时），共享一台合成沙盒。 */
function consoleSnapshot() {
  const cards = [
    { intent: "整理本月报销单据", user: 0, state: "completed", turns: 6, artifacts: 2, age: 2 },
    { intent: "审阅供应商合同条款", user: 1, state: "waiting", turns: 3, artifacts: 1, age: 5 },
    { intent: "汇总季度销售数据", user: 0, state: "stale", turns: 9, artifacts: 4, age: 26 },
  ].map((card, index) => ({
    id: `demo-session-${index + 1}`,
    key: `demo-session-${index + 1}`,
    number: `2026-0925-090${index}-demo000${index + 1}`,
    user_id: CONSOLE_USERS[card.user].id,
    username: CONSOLE_USERS[card.user].username,
    display_name: CONSOLE_USERS[card.user].display_name,
    intent: card.intent,
    reasoning_level: "default",
    source: "web",
    model: "demo-model",
    solution_id: "default",
    run_state: card.state,
    created_at: iso(NOW - card.age * HOUR),
    updated_at: iso(NOW - card.age * HOUR + 20 * 60_000),
    elapsed_seconds: 0,
    metrics: metrics(card.turns, card.artifacts),
    resource_ids: ["demo-sandbox"],
    incomplete: false,
  }))
  return {
    node_id: "demo-node",
    collection_started_at: iso(NOW - 48 * HOUR),
    sampled_at: iso(NOW),
    business_watermark: iso(NOW),
    status: "ready",
    items: cards,
    resources: {
      "demo-sandbox": {
        id: "demo-sandbox",
        state: "running",
        sampled_at: iso(NOW),
        cpu_cores: 0.4,
        memory_bytes: 512 * 1024 * 1024,
        memory_limit_known: true,
        memory_limit_bytes: 8 * 1024 * 1024 * 1024,
        read_bytes_s: 0,
        write_bytes_s: 2048,
        stale: false,
        sessions: cards.length,
      },
    },
    backfilling_sessions: 0,
    total: cards.length,
    live: 0,
    online_sandboxes: 1,
    totals: metrics(18, 7),
    page: 1,
    page_size: 12,
  }
}

async function fulfillJson(page: Page, pattern: string, body: () => unknown) {
  await page.route(pattern, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body()) }),
  )
}

/** 运营中心总览：`GET /api/admin/dashboard/summary`。 */
export function freezeAdminOverview(page: Page) {
  return fulfillJson(page, "**/api/admin/dashboard/summary?*", () => overview)
}

/** LLM 观测：`GET /api/stats/cache`。 */
export function freezeLlmObservation(page: Page) {
  return fulfillJson(page, "**/api/stats/cache?*", cacheStats)
}

/** 会话控制台（管理员卡片视图）：`GET /api/sessions/console/snapshot` 与 `/api/sessions/console/users`。 */
export async function freezeSessionsConsole(page: Page) {
  await fulfillJson(page, "**/api/sessions/console/snapshot?*", consoleSnapshot)
  await fulfillJson(page, "**/api/sessions/console/users", () => ({ items: CONSOLE_USERS }))
}
