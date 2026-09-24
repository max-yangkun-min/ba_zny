import type { APIRequestContext } from "@playwright/test"
import { getJson } from "./app"
import { baseUrl, loginUrl } from "./env"
import type { SocketFrame } from "./recorder"
// @ts-expect-error 纯 JS 模块，与 scripts/redact-sample.mjs 共用
import { createSampleRedactor as createRedactor } from "./sample-redact.mjs"
// @ts-expect-error 纯 JS 模块，单元测试直接验证
import { takeStableSnapshot } from "./snapshot-cursor.mjs"

/**
 * 把一次真实会话录成聊天一致性夹具的录制样本（格式见
 * web/packages/agent-client/tests/fixtures/chat-consistency/README.md，`blade-chat-consistency/v1`）。
 *
 * 录制客户端就是被测页面自己：内置 Web 进入会话时发完整订阅（event_format: raw），
 * 它收到的、带本会话 session_id 的帧按顺序就是样本的 frames。REST 快照由测试进程
 * 在运行中按帧数推进定时拉取 `GET /api/sessions/:id/turns`（不带参数），不经过页面，不计入请求基线。
 */

export const SAMPLE_FORMAT = "blade-chat-consistency/v1"

interface TurnsResponse {
  turns: unknown[]
  next_before: string | null
  current_mode: string
}

interface Snapshot {
  from_frames: number
  response: TurnsResponse
}

/** 请求前后帧数一直对不上、被丢弃的快照：spans 是每次尝试的 [请求前, 返回后] 帧数。 */
export interface DroppedSnapshot {
  attempts: number
  spans: Array<[number, number]>
}

/** 带本会话 session_id 的服务端推送；不含订阅应答（ack）与 replayed=true 的回放批次。 */
export function sessionFrames(frames: SocketFrame[], sessionId: string) {
  return frames
    .filter((f) => f.direction === "received" && !f.event.startsWith("["))
    .filter((f) => {
      const data = f.payload as Record<string, unknown> | null
      return (
        !!data &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        data.session_id === sessionId &&
        data.replayed !== true
      )
    })
    .map((f) => ({ event: f.event, data: f.payload as Record<string, unknown> }))
}

/**
 * 运行中按帧数推进拉 REST 快照：每多收到 `step` 帧、或收到 chat:end 时拉一次。
 * `from_frames` 只在请求前后帧数一致时采用（见 snapshot-cursor.mjs）；不一致重试，
 * 仍不一致就丢弃，记在 dropped 里写进样本元数据。
 */
export function startSnapshotter(
  api: APIRequestContext,
  sessionId: string,
  frames: SocketFrame[],
  step = 3,
) {
  // 会话由这条消息新建，开始前的历史必然为空；README 要求有 from_frames=0 的快照
  const snapshots: Snapshot[] = [
    { from_frames: 0, response: { turns: [], next_before: null, current_mode: "executing" } },
  ]
  const dropped: DroppedSnapshot[] = []
  let stopped = false
  let lastCount = 0
  const take = async () => {
    const result = await takeStableSnapshot({
      countFrames: () => sessionFrames(frames, sessionId).length,
      fetchSnapshot: () =>
        getJson<TurnsResponse>(api, `/api/sessions/${encodeURIComponent(sessionId)}/turns`),
    })
    if (result.ok) {
      snapshots.push({ from_frames: result.fromFrames, response: result.response })
      return true
    }
    dropped.push({ attempts: result.attempts, spans: result.spans })
    return false
  }
  const loop = (async () => {
    while (!stopped) {
      const current = sessionFrames(frames, sessionId)
      const endedSinceLast = current.slice(lastCount).some((f) => f.event === "chat:end")
      if (current.length - lastCount >= step || (endedSinceLast && current.length > lastCount)) {
        lastCount = current.length
        await take().catch(() => undefined)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  })()
  return {
    snapshots,
    /** 停止定时拉取，再拉一份会话结束后的完整历史（样本要求最后一份是完整历史）。 */
    async finish(): Promise<{ snapshots: Snapshot[]; dropped: DroppedSnapshot[] }> {
      stopped = true
      await loop
      if (!(await take())) {
        throw new Error("会话结束后仍在收到本会话的帧，拿不到帧数稳定的完整历史快照，样本未写出")
      }
      return { snapshots, dropped }
    },
  }
}

type Frame = ReturnType<typeof sessionFrames>[number]

function innerEvents(frame: Frame): Array<{ type?: string; payload?: Record<string, unknown> }> {
  if (frame.event !== "turn:events") return []
  return (frame.data.events as Array<{ type?: string; payload?: Record<string, unknown> }>) ?? []
}

/** 按帧里实际出现的事件粗分类别，写进样本的 categories。 */
export function detectCategories(frames: Frame[]): string[] {
  const categories = new Set<string>()
  for (const frame of frames) {
    if (frame.event === "chat:queue:updated") categories.add("queue")
    if (frame.event === "system:error") categories.add("error_turn")
    if (frame.event === "chat:end" && frame.data.status === "paused" && String(frame.data.pause_tool ?? "").includes("AskUserQuestion")) {
      categories.add("ask_unanswered")
    }
    for (const event of innerEvents(frame)) {
      const payload = event.payload ?? {}
      if (event.type === "llm:content:done") categories.add("text")
      if (event.type === "llm:thinking:delta") categories.add("thinking")
      if (event.type === "loop:ask_user_answer") categories.add("ask_answered")
      if (String(event.type).startsWith("compaction")) categories.add("compaction")
      if (payload.loop_name && payload.loop_name !== "root") categories.add("subagent")
      if (event.type === "tool:result:done") {
        const name = String((payload.function as { name?: string } | undefined)?.name ?? "")
        if (name.endsWith("update_plan") && !payload.is_error) categories.add("plan_update")
        else if (!name.endsWith("AskUserQuestion")) categories.add(payload.is_error ? "tool_error" : "tool_success")
      }
    }
  }
  return [...categories].sort()
}

/**
 * 选回放与断线路径的位置，只选有 REST 快照的帧数（README 要求）。
 * 回放：最后一轮 chat:start 之后、收尾批次之前的快照；断线：跨过若干帧，恢复点落在某份快照上。
 */
export function choosePaths(frames: Frame[], snapshots: Snapshot[]) {
  let lastStart = -1
  frames.forEach((f, i) => {
    if (f.event === "chat:start") lastStart = i
  })
  let checkpoint = frames.length
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (innerEvents(frames[i]).some((e) => e.type === "chat:end")) {
      checkpoint = i
      break
    }
  }
  const positions = [...new Set(snapshots.map((s) => s.from_frames))].sort((a, b) => a - b)
  const midRun = positions.filter((p) => p > lastStart + 1 && p < checkpoint)
  const paths: { replay_join_at?: number; reconnect_gap?: [number, number] } = {}
  if (midRun.length) paths.replay_join_at = midRun[Math.floor(midRun.length / 2)]
  const resume = positions.find((p) => p >= lastStart + 4)
  if (resume !== undefined) paths.reconnect_gap = [Math.max(lastStart + 1, resume - 3), resume]
  return paths
}

/**
 * 样本脱敏（规则见 lib/sample-redact.mjs，与 scripts/redact-sample.mjs 共用）。
 * 被测前端与登录地址的主机名（任意端口）换成 backend.example。
 */
export function createSampleRedactor(identity: {
  sessionId: string
  placeholderSessionId: string
  userId?: string | null
  username?: string | null
}): (value: unknown) => unknown {
  return createRedactor({ ...identity, hosts: [new URL(baseUrl).hostname, new URL(loginUrl).hostname] })
}
