import type { APIRequestContext } from "@playwright/test"
import { getJson } from "./app"
import { baseUrl, loginUrl } from "./env"
import type { SocketFrame } from "./recorder"
// @ts-expect-error 纯 JS 模块，与 scripts/redact-sample.mjs 共用
import { createSampleRedactor as createRedactor } from "./sample-redact.mjs"
// @ts-expect-error 纯 JS 模块，单元测试直接验证
import { takeStableSnapshot } from "./snapshot-cursor.mjs"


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

export interface DroppedSnapshot {
  attempts: number
  spans: Array<[number, number]>
}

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

export function startSnapshotter(
  api: APIRequestContext,
  sessionId: string,
  frames: SocketFrame[],
  step = 3,
) {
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

export function createSampleRedactor(identity: {
  sessionId: string
  placeholderSessionId: string
  userId?: string | null
  username?: string | null
}): (value: unknown) => unknown {
  return createRedactor({ ...identity, hosts: [new URL(baseUrl).hostname, new URL(loginUrl).hostname] })
}
