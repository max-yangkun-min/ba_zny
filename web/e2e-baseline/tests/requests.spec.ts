import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type APIRequestContext, expect, type Page, test } from "@playwright/test"
import {
  backendVersion,
  composer,
  configPublicStatus,
  dismissProfileOnboarding,
  getJson,
  pickIdleSessions,
  type SessionSummary,
  sidebarSessionItem,
} from "../lib/app"
import {
  baseUrl,
  commit,
  factoryDwellMs,
  factoryProject,
  idleMaxMs,
  idleMs,
  label,
  outDir,
  recordDir,
  s4Prompt,
  sampleName,
  s4SettleMaxMs,
  s4WindowMs,
  sampleAccount,
  sampleStatePath,
  sessionA,
  sessionB,
  storageStatePath,
} from "../lib/env"
import { RequestRecorder, type SocketFrame } from "../lib/recorder"
import {
  choosePaths,
  createSampleRedactor,
  type DroppedSnapshot,
  detectCategories,
  SAMPLE_FORMAT,
  sessionFrames,
  startSnapshotter,
} from "../lib/sample"
// @ts-expect-error 纯 JS 模块，与 scripts/ 共用
import { reportMarkdown } from "../lib/report.mjs"
// @ts-expect-error 纯 JS 模块，单元测试直接验证
import { sampleAccountProblem } from "../lib/sample-account.mjs"
// @ts-expect-error 纯 JS 模块，单元测试直接验证
import { missingCategories, missingCheckpoints } from "../lib/sample-checkpoints.mjs"

/**
 * 请求基线的四个场景。每个用例用全新的浏览器上下文（只带登录 cookie，
 * 没有 localStorage、没有 HTTP 缓存），结果合并写入同一份 JSON + Markdown。
 */

test.describe.configure({ mode: "serial" })

const baseOrigin = new URL(baseUrl).origin
const jsonPath = join(outDir, `requests-${label}.json`)
const mdPath = join(outDir, `requests-${label}.md`)
/** 本次运行的开始时间：过滤重跑时用它区分哪些场景是这次跑的。 */
const runStartedAt = new Date().toISOString()

let api: APIRequestContext
let sessionsPromise: Promise<[SessionSummary, SessionSummary]> | undefined

test.beforeAll(async ({ playwright }) => {
  api = await playwright.request.newContext({ storageState: storageStatePath })
})

test.afterAll(async () => {
  await api?.dispose()
})

/** S2/S3 用的两个空闲会话，用到时才挑（只跑 S4 时不需要）。 */
function idleSessions() {
  sessionsPromise ??= pickIdleSessions(api, [sessionA, sessionB])
  return sessionsPromise
}

async function saveScenario(id: string, scenario: unknown, params: Record<string, unknown>) {
  await mkdir(outDir, { recursive: true })
  const report = existsSync(jsonPath)
    ? JSON.parse(await readFile(jsonPath, "utf8"))
    : { meta: {}, scenarios: {} }
  // 过滤重跑只替换选中的场景，所以来源跟着场景走；顶层只记最后一次运行跑了哪些场景
  const previousRun = report.meta?.lastRun
  const runScenarios = previousRun?.startedAt === runStartedAt ? previousRun.scenarios : []
  report.meta = {
    label,
    baseUrl: baseOrigin,
    idleMs,
    lastRun: {
      startedAt: runStartedAt,
      frontendCommit: commit,
      scenarios: [...new Set([...runScenarios, id])].sort(),
    },
  }
  // box 可能被别人中途升级，混了版本的基线不可比，所以每个场景各记一次后端版本与公开配置状态
  report.scenarios[id] = {
    ...(scenario as object),
    params,
    source: {
      label,
      frontendCommit: commit,
      generatedAt: new Date().toISOString(),
      runStartedAt,
      backendVersion: await backendVersion(api),
      configPublicStatus: await configPublicStatus(api),
      // queryKeys 记录了不带参数的调用（report.mjs 的 NO_QUERY）；早期场景没有这个标记
      recordsNoQuery: true,
    },
  }
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  await writeFile(mdPath, `${reportMarkdown(report)}\n`)
}

/** 录制中等空闲；超时时在途请求已由记录器写进报告的 idleTimeouts，这里再打个时间标记。 */
async function waitIdle(recorder: RequestRecorder) {
  const { idle } = await recorder.waitForIdle(idleMs, idleMaxMs)
  if (!idle) recorder.mark(`未在 ${idleMaxMs / 1000}s 内静默`)
}

function sessionPath(session: SessionSummary) {
  return `/chat/${session.id}`
}

test("S1 冷启动进入 /chat", async ({ page }) => {
  const recorder = new RequestRecorder(page, baseOrigin)
  recorder.start()
  await page.goto("/chat")
  await expect(composer(page)).toBeVisible({ timeout: 30_000 })
  recorder.mark("输入框可见")
  await waitIdle(recorder)
  const scenario = await recorder.stop({
    title: "冷启动进入 /chat",
    description: `全新上下文（只有登录 cookie），打开 /chat，记录到网络静默 ${idleMs / 1000}s。`,
  })
  await saveScenario("S1", scenario, {})
})

test("S2 打开一个空闲会话", async ({ page }) => {
  const [a] = await idleSessions()
  const recorder = new RequestRecorder(page, baseOrigin)
  recorder.start()
  await page.goto(sessionPath(a))
  await expect(sidebarSessionItem(page, a)).toBeVisible({ timeout: 30_000 })
  recorder.mark("侧栏可见")
  await waitIdle(recorder)
  const scenario = await recorder.stop({
    title: "直接打开空闲会话 /chat/:id",
    description: `全新上下文，深链打开空闲会话，记录到网络静默 ${idleMs / 1000}s。`,
  })
  await saveScenario("S2", scenario, { session: a.id })
})

test("S3 两个会话间来回切换 3 次", async ({ page }) => {
  const [a, b] = await idleSessions()
  const recorder = new RequestRecorder(page, baseOrigin)
  await page.goto(sessionPath(a))
  await expect(sidebarSessionItem(page, b)).toBeVisible({ timeout: 30_000 })
  await recorder.waitForIdle(idleMs, idleMaxMs)

  recorder.start()
  for (let round = 1; round <= 3; round += 1) {
    for (const target of [b, a]) {
      // 点在标题左侧：行右端浮着悬停操作按钮（对话分支、移动等），点正中会点到它们
      await sidebarSessionItem(page, target).click({ position: { x: 40, y: 12 } })
      await expect(page).toHaveURL((url) => url.pathname === sessionPath(target))
      recorder.mark(`第${round}轮 → ${target === a ? "A" : "B"}`)
      await waitIdle(recorder)
    }
  }
  const scenario = await recorder.stop({
    title: "侧栏点击在两个会话间来回切换 3 次",
    description: `先打开会话 A 并等静默（不计入），然后侧栏点击 A→B→A 共 3 轮（6 次切换），每次切换后等静默 ${idleMs / 1000}s。`,
  })
  await saveScenario("S3", scenario, { sessionA: a.id, sessionB: b.id })
})

test.describe("S4", () => {
  // 会话样本只能用合成账号录：配置了就整个 S4 用它登录（请求统计与样本同一账号），
  // 没配置时 S4 仍用主账号记请求统计，到写样本前的账号守卫处失败
  test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

  test("S4 会话运行中 60 秒（同时录制会话样本）", async ({ page, playwright }) => {
    const s4Api = await playwright.request.newContext({
      storageState: sampleAccount ? sampleStatePath : storageStatePath,
    })
    const recorder = new RequestRecorder(page, baseOrigin, { keepFrames: true })
    await page.goto("/chat")
    await expect(composer(page)).toBeVisible({ timeout: 30_000 })
    await recorder.waitForIdle(idleMs, idleMaxMs)
    // 合成账号第一次登录会弹资料引导，在开始记录前跳过（跳过请求不计入 S4）
    await dismissProfileOnboarding(page)
    await recorder.waitForIdle(idleMs, idleMaxMs)

    recorder.start()
    await composer(page).click()
    await page.keyboard.type(s4Prompt)
    await page.keyboard.press("Enter")
    recorder.mark("发送")
    await page.waitForURL(/\/chat\/[^/]+$/, { timeout: 60_000 })
    const sessionId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop() ?? "")
    recorder.mark("进入会话页")
    const snapshotter = startSnapshotter(s4Api, sessionId, recorder.frames)
    const remaining = s4WindowMs - recorder.now()
    if (remaining > 0) await page.waitForTimeout(remaining)
    const scenario = await recorder.stop({
      title: "首页发送一条消息后会话运行 60 秒",
      description: `全新上下文打开 /chat 并等静默（不计入），在首页输入框发送一条会触发工具调用的消息，记录发送后 ${s4WindowMs / 1000}s。包含新建会话本身的请求。`,
    })
    await saveScenario("S4", scenario, {
      prompt: s4Prompt,
      session: sessionId,
      account: sampleAccount ? "synthetic" : "main",
    })

    // ---- 会话样本：运行中按帧数拉 REST 快照，等会话结束后落盘 ----
    // 快照从拿到会话 ID 起就在后台跑（见上方 snapshotter），这里等 chat:end 后收尾
    const ended = await waitForChatEnd(page, recorder.frames, sessionId, s4SettleMaxMs)
    const { snapshots, dropped } = await snapshotter.finish()
    recorder.stopFrames()
    if (!ended) {
      // 没等到 chat:end 的样本是截断的：最后一份快照不是完整历史，一致性夹具会拿它比出假差异。
      // 夹具加载时只校验格式，所以在这里拦住：不写样本，让用例失败。S4 的请求统计已在上面保存。
      const reason = `${s4SettleMaxMs / 1000}s 内没有等到会话 ${sessionId} 的 chat:end，样本不完整，未写出（已有样本保持不变）。S4 请求统计已保存；可调大 BASELINE_S4_SETTLE_MAX_MS 后重跑 pnpm record。`
      test.info().annotations.push({ type: "sample-skipped", description: reason })
      throw new Error(reason)
    }
    // 账号守卫：会话样本收录任意帧和历史，只有合成账号录的才能写成样本（脱敏器只作兜底）
    const me = await getJson<Record<string, unknown>>(s4Api, "/api/auth/me")
    const problem = sampleAccountProblem(me, sampleAccount)
    if (problem) {
      const reason = `${problem}：会话样本只能用专门的合成账号录制，未写出（已有样本保持不变）。S4 请求统计已保存。`
      test.info().annotations.push({ type: "sample-skipped", description: reason })
      throw new Error(reason)
    }
    const recordedFrames = sessionFrames(recorder.frames, sessionId)
    const checkpointProblem =
      missingCategories(detectCategories(recordedFrames)) ?? missingCheckpoints(choosePaths(recordedFrames, snapshots))
    if (checkpointProblem) {
      const reason = `${checkpointProblem}：样本未写出（已有样本保持不变），请重跑 S4。S4 请求统计已保存。`
      test.info().annotations.push({ type: "sample-skipped", description: reason })
      throw new Error(reason)
    }
    await writeSample(s4Api, sessionId, recorder.frames, snapshots, dropped)
    await s4Api.dispose()
  })
})

test.describe("软件工厂", () => {
  // 工厂项目只能用合成账号下的合成项目（BASELINE_FACTORY_PROJECT），整组用合成账号登录；
  // 没配置时跳过，不回退到主账号里的真实项目
  test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

  test("S5 打开软件工厂项目列表 /projects", async ({ page }) => {
    test.skip(!sampleAccount, "没有配置合成账号 BASELINE_SAMPLE_ACCOUNT")
    const recorder = new RequestRecorder(page, baseOrigin)
    recorder.start()
    await page.goto("/projects")
    await expect(composer(page)).toBeVisible({ timeout: 30_000 })
    recorder.mark("输入框可见")
    await waitIdle(recorder)
    const scenario = await recorder.stop({
      title: "打开软件工厂项目列表 /projects",
      description: `全新上下文（合成账号），打开 /projects，记录到网络静默 ${idleMs / 1000}s。`,
    })
    await saveScenario("S5", scenario, { account: "synthetic" })
  })

  test("S6 打开软件工厂项目对话并停留", async ({ page }) => {
    test.skip(!sampleAccount || !factoryProject, "没有配置合成账号或合成项目 BASELINE_FACTORY_PROJECT")
    const recorder = new RequestRecorder(page, baseOrigin)
    recorder.start()
    await page.goto(`/p/${factoryProject}/chat`)
    await expect(composer(page)).toBeVisible({ timeout: 30_000 })
    recorder.mark("输入框可见")
    await waitIdle(recorder)
    recorder.mark("首次静默")
    // 固定停留窗口：轮询按时间触发，只等静默看不出来
    const remaining = factoryDwellMs - recorder.now()
    if (remaining > 0) await page.waitForTimeout(remaining)
    const scenario = await recorder.stop({
      title: "打开软件工厂项目对话并停留",
      description: `全新上下文（合成账号），深链打开 /p/:id/chat，从导航起记录 ${factoryDwellMs / 1000}s（含轮询）。`,
    })
    await saveScenario("S6", scenario, { project: factoryProject, dwellMs: factoryDwellMs, account: "synthetic" })
  })
})

async function waitForChatEnd(page: Page, frames: SocketFrame[], sessionId: string, maxMs: number) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (sessionFrames(frames, sessionId).some((f) => f.event === "chat:end")) {
      // 结束事件后通常还有少量收尾推送（标题、状态），多等一会儿
      await page.waitForTimeout(3_000)
      return true
    }
    await page.waitForTimeout(500)
  }
  return false
}

async function writeSample(
  sampleApi: APIRequestContext,
  sessionId: string,
  frames: SocketFrame[],
  snapshots: Awaited<ReturnType<ReturnType<typeof startSnapshotter>["finish"]>>["snapshots"],
  dropped: DroppedSnapshot[],
) {
  const me = await getJson<{ id?: string; username?: string }>(sampleApi, "/api/auth/me")
  const sampleFrames = sessionFrames(frames, sessionId)
  const redact = createSampleRedactor({
    sessionId,
    placeholderSessionId: `rec-${sampleName}`,
    userId: me.id,
    username: me.username,
  })
  const sample = {
    format: SAMPLE_FORMAT,
    name: sampleName,
    title: `真实会话录制：${s4Prompt.slice(0, 40)}`,
    categories: detectCategories(sampleFrames),
    source: "recorded",
    session_id: `rec-${sampleName}`,
    frames: redact(sampleFrames),
    history: { snapshots: redact(snapshots) },
    paths: choosePaths(sampleFrames, snapshots),
    recording: {
      recorded_at: new Date().toISOString(),
      frontend_commit: commit,
      backend_version: await backendVersion(sampleApi),
      // 账号类型（不写账号名）：写样本前已核对是 BASELINE_SAMPLE_ACCOUNT 指定的普通权限合成账号
      account: "synthetic",
      session_ended: true,
      // REST 快照只在请求前后帧数一致时采用；一直对不上而丢弃的记在这里
      snapshot_cursor: "stable-before-after",
      dropped_snapshots: dropped,
    },
  }
  await mkdir(recordDir, { recursive: true })
  const file = join(recordDir, `${sampleName}.json`)
  await writeFile(file, `${JSON.stringify(sample, null, 2)}\n`)
  test.info().annotations.push({
    type: "sample",
    description: `${file}（${sampleFrames.length} 帧，${snapshots.length} 份 REST 快照，类别 ${sample.categories.join("/")}）`,
  })
}
