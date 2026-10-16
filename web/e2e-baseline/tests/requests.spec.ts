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
const runStartedAt = new Date().toISOString()

let api: APIRequestContext
let sessionsPromise: Promise<[SessionSummary, SessionSummary]> | undefined

test.beforeAll(async ({ playwright }) => {
  api = await playwright.request.newContext({ storageState: storageStatePath })
})

test.afterAll(async () => {
  await api?.dispose()
})

function idleSessions() {
  sessionsPromise ??= pickIdleSessions(api, [sessionA, sessionB])
  return sessionsPromise
}

async function saveScenario(id: string, scenario: unknown, params: Record<string, unknown>) {
  await mkdir(outDir, { recursive: true })
  const report = existsSync(jsonPath)
    ? JSON.parse(await readFile(jsonPath, "utf8"))
    : { meta: {}, scenarios: {} }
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
      recordsNoQuery: true,
    },
  }
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  await writeFile(mdPath, `${reportMarkdown(report)}\n`)
}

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
  test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

  test("S4 会话运行中 60 秒（同时录制会话样本）", async ({ page, playwright }) => {
    const s4Api = await playwright.request.newContext({
      storageState: sampleAccount ? sampleStatePath : storageStatePath,
    })
    const recorder = new RequestRecorder(page, baseOrigin, { keepFrames: true })
    await page.goto("/chat")
    await expect(composer(page)).toBeVisible({ timeout: 30_000 })
    await recorder.waitForIdle(idleMs, idleMaxMs)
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

    const ended = await waitForChatEnd(page, recorder.frames, sessionId, s4SettleMaxMs)
    const { snapshots, dropped } = await snapshotter.finish()
    recorder.stopFrames()
    if (!ended) {
      const reason = `${s4SettleMaxMs / 1000}s 内没有等到会话 ${sessionId} 的 chat:end，样本不完整，未写出（已有样本保持不变）。S4 请求统计已保存；可调大 BASELINE_S4_SETTLE_MAX_MS 后重跑 pnpm record。`
      test.info().annotations.push({ type: "sample-skipped", description: reason })
      throw new Error(reason)
    }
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
      account: "synthetic",
      session_ended: true,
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
